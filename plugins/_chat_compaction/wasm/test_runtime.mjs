import assert from "node:assert/strict";
import test from "node:test";

import {
  COMPACTION_JOURNAL_KEY_PREFIX,
  createCompactionRuntime,
  normalizeHistory,
} from "./runtime.js";

class MemoryStorage {
  constructor(seed = {}, { failSetAt = 0, failRemoveAt = [] } = {}) {
    this.values = new Map(Object.entries(seed));
    this.failSetAt = failSetAt;
    this.failRemoveAt = new Set(Array.isArray(failRemoveAt) ? failRemoveAt : [failRemoveAt]);
    this.setCalls = 0;
    this.removeCalls = 0;
  }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) {
    this.setCalls += 1;
    if (this.failSetAt === this.setCalls) throw new Error(`storage failure ${this.setCalls}`);
    this.values.set(key, String(value));
  }
  removeItem(key) {
    this.removeCalls += 1;
    if (this.failRemoveAt.has(this.removeCalls)) throw new Error(`remove failure ${this.removeCalls}`);
    this.values.delete(key);
  }
}

class HistoryAdapter {
  constructor(history) { this.history = structuredClone(history); }
  async read() { return structuredClone(this.history); }
  async write(_contextId, history) { this.history = structuredClone(history); }
}

const source = () => [
  { role: "system", content: "Follow policy." },
  { role: "user", content: "Investigate α and preserve \ud800 safely." },
  { role: "assistant", content: "Checking.", tool_calls: [{ id: "call-1", name: "lookup", arguments: { topic: "α" } }] },
  { role: "tool", content: "Evidence ✓", tool_call_id: "call-1" },
  { role: "assistant", content: "The current answer is partial." },
];

function runtime(history = source(), options = {}) {
  const storage = options.storage || new MemoryStorage();
  const adapter = options.adapter || new HistoryAdapter(history);
  const instance = createCompactionRuntime({
    storage,
    historyAdapter: adapter,
    summarizer: options.summarizer || (async () => "Résumé: α is still open; next verify evidence."),
    hooks: options.hooks || {},
  });
  return { storage, adapter, instance };
}

test("compaction preserves leading system order and replaces the intended span with one summary", async () => {
  const { storage, adapter, instance } = runtime();
  const result = await instance.compact("chat-a");
  assert.equal(result.ok, true);
  assert.equal(result.sourceCount, 5);
  assert.deepEqual(adapter.history, [
    { role: "system", content: "Follow policy." },
    { role: "assistant", content: "Résumé: α is still open; next verify evidence." },
  ]);
  assert.equal(storage.getItem(`${COMPACTION_JOURNAL_KEY_PREFIX}chat-a`), null);
  assert.match(result.sourceChecksum, /^[0-9a-f]{64}$/);
  assert.match(result.resultChecksum, /^[0-9a-f]{64}$/);
});

test("history validation accepts ordered tools and rejects unsafe, secret, malformed, and oversized data", () => {
  assert.equal(normalizeHistory(source()).spanStart, 1);
  assert.throws(() => normalizeHistory([{ role: "user", content: "x", provider_key: "marker" }, { role: "assistant", content: "y" }]), /credential-like|unsupported/);
  assert.throws(() => normalizeHistory([{ role: "user", content: "x" }, { role: "tool", content: "y", tool_call_id: "missing" }]), /missing/);
  assert.throws(() => normalizeHistory([{ role: "user", content: "x" }, { role: "assistant", content: "y", tool_calls: [{ id: "c", name: "tool", arguments: { api_key: "marker" } }] }, { role: "tool", content: "z", tool_call_id: "c" }]), /credential-like/);
  assert.throws(() => normalizeHistory([{ role: "user", content: "x" }, { role: "assistant", content: "y".repeat(64_001) }]), /too large/);
  const polluted = JSON.parse('[{"role":"user","content":"x","__proto__":{"polluted":true}},{"role":"assistant","content":"y"}]');
  assert.throws(() => normalizeHistory(polluted), /unsafe/);
  for (const key of ["clientSecret", "refresh_token", "bearer", "set-cookie", "sessionId", "providerConfig", "hidden_draft"]) {
    const malicious = [
      { role: "user", content: "x" },
      { role: "assistant", content: "tool", tool_calls: [{ id: "c", name: "tool", arguments: { [key]: "fake-marker" } }] },
      { role: "tool", content: "done", tool_call_id: "c" },
    ];
    assert.throws(() => normalizeHistory(malicious), /credential-like|transient/);
  }
  const benignMetadataNames = source();
  benignMetadataNames[2].tool_calls[0].arguments = {
    token_count: 42,
    tokens_used: 17,
    provider: "openai",
    author: "Ada",
  };
  assert.equal(normalizeHistory(benignMetadataNames).history[2].tool_calls[0].arguments.provider, "openai");
  for (const key of [
    "github_token", "clientSecret", "providerConfig", "authorizationHeader",
    "token", "apiToken", "oauth_token", "repository_token", "passwd", "keyPassphrase",
  ]) {
    const unsafe = source();
    unsafe[2].tool_calls[0].arguments = { [key]: "fake-marker" };
    assert.throws(() => normalizeHistory(unsafe), /credential-like|transient/);
  }
  assert.throws(() => normalizeHistory([...(Array.from({ length: 501 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: "x" })))]), /too large/);
});

test("UTF-8 backup preserves a lone surrogate logically and records count, checksum, and phase", async () => {
  let releaseSummary;
  let enteredSummary;
  const entered = new Promise((resolve) => { enteredSummary = resolve; });
  const pending = new Promise((resolve) => { releaseSummary = resolve; });
  const { storage, instance } = runtime(source(), {
    summarizer: async () => {
      enteredSummary();
      return pending;
    },
  });
  const compacting = instance.compact("chat-unicode");
  await entered;
  const key = instance.journalKey("chat-unicode");
  const journal = JSON.parse(storage.getItem(key));
  const backupBytes = Uint8Array.from(Buffer.from(journal.backup_utf8_b64, "base64"));
  const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(backupBytes));
  const digest = await crypto.subtle.digest("SHA-256", backupBytes);
  const checksum = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
  assert.equal(journal.version, 1);
  assert.equal(journal.phase, "summarizing");
  assert.equal(journal.source_count, source().length);
  assert.equal(journal.source_checksum, checksum);
  assert.equal(decoded[1].content, source()[1].content);
  assert.equal(decoded[1].content.includes("\ud800"), true);
  assert.equal(new TextDecoder().decode(backupBytes).includes("\\ud800"), true);

  await assert.rejects(instance.compact("chat-unicode"), /already/);
  await assert.rejects(instance.recover("chat-unicode"), /already running/);
  releaseSummary("Safe summary after Unicode backup.");
  await compacting;
});

test("credential-like values are rejected before backup and from generated summaries", async () => {
  for (const marker of [
    "api_key=sk-fake-marker12345",
    "Authorization: Bearer fake-marker-token",
    ["-----BEGIN", "PRIVATE KEY-----\nfake-marker\n-----END PRIVATE KEY-----"].join(" "),
    "set-cookie: sid=fake-marker-value",
  ]) {
    const unsafe = source();
    unsafe[1].content = marker;
    const { storage, adapter, instance } = runtime(unsafe);
    await assert.rejects(instance.compact("chat-secret"), /credential-like/);
    assert.deepEqual(adapter.history, unsafe);
    assert.equal(storage.getItem(instance.journalKey("chat-secret")), null);
    assert.equal([...storage.values.values()].some((value) => value.includes("fake-marker")), false);
  }

  const original = source();
  const { storage, adapter, instance } = runtime(original, {
    summarizer: async () => "Bearer fake-marker-token",
  });
  await assert.rejects(instance.compact("chat-summary-secret"), /credential-like/);
  assert.deepEqual(adapter.history, original);
  assert.equal(storage.getItem(instance.journalKey("chat-summary-secret")), null);
});

test("model, validation, abort, and every phase-hook failure restore the exact source", async () => {
  const original = source();
  for (const phase of ["backup", "summarizing", "prepared", "history-written", "committed"]) {
    const { storage, adapter, instance } = runtime(original, {
      hooks: { onPhase: async (current) => { if (current === phase) throw new Error(`fail ${phase}`); } },
    });
    await assert.rejects(instance.compact(`chat-${phase}`), new RegExp(`fail ${phase}`));
    assert.deepEqual(adapter.history, original, `source restored after ${phase}`);
    assert.equal(storage.getItem(instance.journalKey(`chat-${phase}`)), null);
  }

  for (const summarizer of [async () => { throw new Error("model failed"); }, async () => "", async () => "x".repeat(64_001)]) {
    const { storage, adapter, instance } = runtime(original, { summarizer });
    await assert.rejects(instance.compact("chat-model"));
    assert.deepEqual(adapter.history, original);
    assert.equal(storage.getItem(instance.journalKey("chat-model")), null);
  }

  const preAborted = new AbortController();
  preAborted.abort();
  const before = runtime(original);
  await assert.rejects(before.instance.compact("chat-abort-before", { signal: preAborted.signal }), { name: "AbortError" });
  assert.deepEqual(before.adapter.history, original);

  const afterWriteController = new AbortController();
  const afterWrite = runtime(original, {
    hooks: { onPhase: async (phase) => { if (phase === "history-written") afterWriteController.abort(); } },
  });
  await assert.rejects(afterWrite.instance.compact("chat-abort-after", { signal: afterWriteController.signal }), { name: "AbortError" });
  assert.deepEqual(afterWrite.adapter.history, original);
});

test("storage failure at each journal write rolls back without a stale journal", async () => {
  for (const failSetAt of [1, 2, 3, 4]) {
    const storage = new MemoryStorage({}, { failSetAt });
    const adapter = new HistoryAdapter(source());
    const { instance } = runtime(source(), { storage, adapter });
    await assert.rejects(instance.compact(`chat-storage-${failSetAt}`), /storage failure/);
    assert.deepEqual(adapter.history, source());
    assert.equal(storage.getItem(instance.journalKey(`chat-storage-${failSetAt}`)), null);
  }
});

test("an adapter that mutates then throws is restored exactly", async () => {
  const original = source();
  const adapter = new HistoryAdapter(original);
  let writes = 0;
  adapter.write = async (_contextId, history) => {
    writes += 1;
    adapter.history = structuredClone(history);
    if (writes === 1) throw new Error("mutated then failed");
  };
  const { storage, instance } = runtime(original, { adapter });
  await assert.rejects(instance.compact("chat-partial"), /mutated then failed/);
  assert.equal(writes, 2);
  assert.deepEqual(adapter.history, original);
  assert.equal(storage.getItem(instance.journalKey("chat-partial")), null);
});

async function captureCrashJournal(phase) {
  const storage = new MemoryStorage();
  const adapter = new HistoryAdapter(source());
  let captured = null;
  let compacted = null;
  const { instance } = runtime(source(), {
    storage,
    adapter,
    hooks: {
      onPhase: async (current) => {
        if (current !== phase) return;
        captured = storage.getItem(instance.journalKey("chat-recovery"));
        compacted = structuredClone(adapter.history);
        throw new Error(`simulated crash at ${phase}`);
      },
    },
  });
  await assert.rejects(instance.compact("chat-recovery"), /simulated crash/);
  assert.ok(captured);
  return { captured, compacted };
}

test("reload restores early phases, resumes prepared, and finalizes committed deterministically", async () => {
  for (const phase of ["backup", "summarizing"]) {
    const { captured } = await captureCrashJournal(phase);
    const storage = new MemoryStorage({ [`${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`]: captured });
    const interrupted = [{ role: "user", content: "interrupted" }, { role: "assistant", content: "state" }];
    const adapter = new HistoryAdapter(interrupted);
    const recovered = runtime([], { storage, adapter });
    const result = await recovered.instance.recover("chat-recovery");
    assert.equal(result.action, "discarded-stale");
    assert.deepEqual(adapter.history, interrupted);
  }

  const prepared = await captureCrashJournal("prepared");
  const preparedStorage = new MemoryStorage({ [`${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`]: prepared.captured });
  const preparedAdapter = new HistoryAdapter(source());
  const preparedRuntime = runtime([], { storage: preparedStorage, adapter: preparedAdapter });
  const resumed = await preparedRuntime.instance.recover("chat-recovery");
  assert.equal(resumed.action, "resumed");
  assert.deepEqual(preparedAdapter.history, [
    { role: "system", content: "Follow policy." },
    { role: "assistant", content: "Résumé: α is still open; next verify evidence." },
  ]);

  const committed = await captureCrashJournal("committed");
  const committedStorage = new MemoryStorage({ [`${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`]: committed.captured });
  const committedAdapter = new HistoryAdapter(committed.compacted);
  const committedRuntime = runtime([], { storage: committedStorage, adapter: committedAdapter });
  const finalized = await committedRuntime.instance.recover("chat-recovery");
  assert.equal(finalized.action, "finalized");
  assert.deepEqual(committedAdapter.history, committed.compacted);
  assert.equal(committedStorage.getItem(`${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`), null);
});

test("a new message during summarization survives without any compaction write", async () => {
  const original = source();
  const newer = [
    ...original,
    { role: "user", content: "This arrived while the summary model was running." },
    { role: "assistant", content: "This newer exchange must survive exactly." },
  ];
  const storage = new MemoryStorage();
  const adapter = new HistoryAdapter(original);
  const { instance } = runtime(original, {
    storage,
    adapter,
    summarizer: async () => {
      adapter.history = structuredClone(newer);
      return "A stale summary that must never be written.";
    },
  });
  await assert.rejects(instance.compact("chat-lost-update"), { name: "CompactionConflictError" });
  assert.deepEqual(adapter.history, newer);
  assert.equal(storage.getItem(instance.journalKey("chat-lost-update")), null);
});

test("recovery discards a stale prepared journal without overwriting valid newer history", async () => {
  const prepared = await captureCrashJournal("prepared");
  const newer = [
    ...source(),
    { role: "user", content: "Newer user message after the journal snapshot." },
    { role: "assistant", content: "Newer assistant response after the journal snapshot." },
  ];
  const key = `${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`;
  const storage = new MemoryStorage({ [key]: prepared.captured });
  const adapter = new HistoryAdapter(newer);
  const recovered = runtime([], { storage, adapter });
  const result = await recovered.instance.recover("chat-recovery");
  assert.equal(result.action, "discarded-conflict");
  assert.equal(result.ok, false);
  assert.deepEqual(adapter.history, newer);
  assert.equal(storage.getItem(key), null);
});

test("a retained committed journal never reapplies a result after rollback restored source", async () => {
  const original = source();
  const storage = new MemoryStorage({}, { failRemoveAt: [1, 2] });
  const adapter = new HistoryAdapter(original);
  const first = runtime(original, { storage, adapter });
  await assert.rejects(first.instance.compact("chat-remove-failure"), /remove failure/);
  assert.deepEqual(adapter.history, original);
  const key = first.instance.journalKey("chat-remove-failure");
  assert.equal(JSON.parse(storage.getItem(key)).phase, "committed");

  storage.failRemoveAt.clear();
  const recovered = runtime([], { storage, adapter });
  const result = await recovered.instance.recover("chat-remove-failure");
  assert.equal(result.action, "discarded-rolled-back");
  assert.deepEqual(adapter.history, original);
  assert.equal(storage.getItem(key), null);
});

test("corrupt journals are discarded without mutating history", async () => {
  const original = source();
  for (const raw of ["{broken", JSON.stringify({ version: 99 }), "x".repeat(3_145_729)]) {
    const key = `${COMPACTION_JOURNAL_KEY_PREFIX}chat-corrupt`;
    const storage = new MemoryStorage({ [key]: raw, unrelated: "keep" });
    const adapter = new HistoryAdapter(original);
    const { instance } = runtime([], { storage, adapter });
    const recovered = await instance.recover("chat-corrupt");
    assert.equal(recovered.action, "discarded-corrupt");
    assert.deepEqual(adapter.history, original);
    assert.equal(storage.getItem(key), null);
    assert.equal(storage.getItem("unrelated"), "keep");
  }
});

test("recover and compact share one per-context lock", async () => {
  const prepared = await captureCrashJournal("prepared");
  const key = `${COMPACTION_JOURNAL_KEY_PREFIX}chat-recovery`;
  const storage = new MemoryStorage({ [key]: prepared.captured });
  const adapter = new HistoryAdapter(source());
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const originalWrite = adapter.write.bind(adapter);
  adapter.write = async (...args) => {
    await waiting;
    return originalWrite(...args);
  };
  const first = runtime([], { storage, adapter }).instance;
  const second = runtime([], { storage, adapter }).instance;
  const recovering = first.recover("chat-recovery");
  await assert.rejects(second.recover("chat-recovery"), /already running/);
  await assert.rejects(second.compact("chat-recovery"), /already/);
  release();
  assert.equal((await recovering).action, "resumed");
});

test("separate runtime instances reject a compact race before the journal write", async () => {
  const storage = new MemoryStorage();
  const adapter = new HistoryAdapter(source());
  let releaseRead;
  let enteredRead;
  const entered = new Promise((resolve) => { enteredRead = resolve; });
  const waiting = new Promise((resolve) => { releaseRead = resolve; });
  const originalRead = adapter.read.bind(adapter);
  adapter.read = async (...args) => {
    enteredRead();
    await waiting;
    return originalRead(...args);
  };
  const first = runtime([], { storage, adapter }).instance;
  const second = runtime([], { storage, adapter }).instance;
  const compacting = first.compact("chat-shared-lock");
  await entered;
  await assert.rejects(second.compact("chat-shared-lock"), /already/);
  await assert.rejects(second.recover("chat-shared-lock"), /already running/);
  releaseRead();
  assert.equal((await compacting).ok, true);
});
