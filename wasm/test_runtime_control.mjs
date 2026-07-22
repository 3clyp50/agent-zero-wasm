import assert from "node:assert/strict";
import test from "node:test";

import {
  RUNTIME_CONTROL_LIMITS,
  RUNTIME_CONTROL_STORAGE_KEY,
  RuntimeControlError,
  RuntimeControlPlane,
  validateRuntimeControlEnvelope,
  validateRuntimeControlRequest,
} from "./runtime-control.js";

class MemoryStorage {
  constructor(entries = {}) {
    this.values = new Map(Object.entries(entries));
  }

  getItem(key) {
    return this.values.get(key) ?? null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

function ids(...values) {
  let index = 0;
  return () => values[index++] || "fallback-" + index;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function turnSnapshot() {
  return {
    context: "chat-a",
    paused: false,
    log_progress: "Agent working",
    log_progress_active: true,
    contexts: [
      { id: "chat-a", running: true, paused: false },
      { id: "chat-b", running: false, paused: false },
    ],
  };
}

test("corrupt, oversized, future, and non-allowlisted persisted state is discarded", () => {
  for (const raw of [
    "not-json",
    JSON.stringify({ version: 99, contexts: [] }),
    JSON.stringify({ version: 1, contexts: [], api_key: "must-not-persist" }),
    "x".repeat(RUNTIME_CONTROL_LIMITS.persistedBytes + 1),
  ]) {
    const storage = new MemoryStorage({ [RUNTIME_CONTROL_STORAGE_KEY]: raw });
    const plane = new RuntimeControlPlane({ storage, randomId: ids("one") });
    assert.deepEqual(plane.queue("chat-a"), []);
    assert.equal(storage.getItem(RUNTIME_CONTROL_STORAGE_KEY), null);
  }

  assert.throws(
    () => validateRuntimeControlEnvelope({ version: 1, contexts: [], token: "secret" }),
    /unsupported field: token/,
  );
});

test("queue state is ordered, idempotent, versioned, persisted, and committed exactly once", () => {
  const storage = new MemoryStorage();
  const plane = new RuntimeControlPlane({
    storage,
    randomId: ids("auto", "reservation-one", "reservation-two", "reservation-three"),
  });

  assert.deepEqual(
    plane.queueAdd({ context: "chat-a", item_id: "first", text: " First " }),
    { ok: true, item_id: "first", queue_length: 1 },
  );
  assert.deepEqual(
    plane.queueAdd({
      context: "chat-a",
      item_id: "second",
      text: "Second",
      attachments: [{ filename: "evidence.txt" }],
    }),
    { ok: true, item_id: "second", queue_length: 2 },
  );
  assert.deepEqual(
    plane.queueAdd({ context: "chat-a", item_id: "first", text: "First" }),
    { ok: true, item_id: "first", queue_length: 2 },
  );
  assert.throws(
    () => plane.queueAdd({ context: "chat-a", item_id: "first", text: "changed" }),
    (error) => error instanceof RuntimeControlError && error.status === 409,
  );

  const persisted = JSON.parse(storage.getItem(RUNTIME_CONTROL_STORAGE_KEY));
  assert.deepEqual(Object.keys(persisted).sort(), ["contexts", "version"]);
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.contexts[0].queue.map((item) => item.id), ["first", "second"]);

  const restored = new RuntimeControlPlane({ storage, randomId: ids("restored") });
  assert.deepEqual(restored.queue("chat-a").map((item) => item.seq), [1, 2]);

  const all = restored.reserveQueue({ context: "chat-a", send_all: true });
  assert.deepEqual(all.items.map((item) => item.id), ["first", "second"]);
  assert.throws(
    () => restored.reserveQueue({ context: "chat-a", item_id: "first" }),
    (error) => error instanceof RuntimeControlError && error.status === 409,
  );
  assert.equal(restored.rollbackQueue(all.token), true);
  assert.deepEqual(restored.queue("chat-a").map((item) => item.id), ["first", "second"]);

  const first = restored.reserveQueue({ context: "chat-a", item_id: "first" });
  assert.equal(restored.commitQueue(first.token), true);
  assert.equal(restored.commitQueue(first.token), false);
  assert.deepEqual(restored.queue("chat-a").map((item) => item.id), ["second"]);
  assert.deepEqual(restored.queueRemove({ context: "chat-a" }), { ok: true, remaining: 0 });
});

test("queue import and endpoint bodies have strict, bounded public shapes", () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  plane.importQueue("chat-a", {
    version: 1,
    context: "chat-a",
    next_seq: 3,
    queue: [
      { id: "two", seq: 2, text: "second", attachments: ["safe.txt"] },
      { id: "one", seq: 1, text: "first", attachments: [] },
    ],
  });
  assert.deepEqual(plane.queue("chat-a").map((item) => item.id), ["one", "two"]);
  assert.deepEqual(plane.exportQueue("chat-a"), {
    version: 1,
    context: "chat-a",
    next_seq: 3,
    queue: [
      { id: "one", seq: 1, text: "first", attachments: [] },
      { id: "two", seq: 2, text: "second", attachments: ["safe.txt"] },
    ],
  });

  assert.throws(
    () => plane.importQueue("chat-b", { ...plane.exportQueue("chat-a"), context: "chat-a" }),
    /another context/,
  );
  assert.throws(
    () => plane.importQueue("chat-a", { ...plane.exportQueue("chat-a"), api_key: "no" }),
    /unsupported field: api_key/,
  );
  const duplicated = plane.exportQueue("chat-a");
  duplicated.queue[1].id = "one";
  assert.throws(() => plane.importQueue("chat-a", duplicated), /Duplicate queue item id/);

  assert.deepEqual(
    validateRuntimeControlRequest("/message_queue_add", {
      context: "chat-a",
      text: " hello ",
      attachments: ["a.txt"],
      item_id: "item-1",
    }),
    { context: "chat-a", text: "hello", attachments: ["a.txt"], item_id: "item-1" },
  );
  assert.deepEqual(
    validateRuntimeControlRequest("/nudge", { ctxid: "chat-a", turn_id: "turn-1" }),
    { context: "chat-a", turn_id: "turn-1" },
  );
  assert.throws(
    () => validateRuntimeControlRequest("/pause", {
      context: "chat-a",
      paused: true,
      apiKey: "must-not-cross",
    }),
    /unsupported field: apiKey/,
  );
  assert.throws(
    () => validateRuntimeControlRequest("/chat_load", {
      chats: Array.from({ length: 33 }, () => "{}"),
    }),
    /1 to 32/,
  );
  assert.throws(
    () => validateRuntimeControlRequest("/message_queue_add", {
      context: "chat-a",
      text: "x".repeat(RUNTIME_CONTROL_LIMITS.queueTextChars + 1),
    }),
    (error) => error instanceof RuntimeControlError && error.status === 413,
  );
  assert.throws(
    () => validateRuntimeControlRequest("/message_queue_add", {
      context: "chat-a",
      text: "file",
      attachments: ["../escape.txt"],
    }),
    /filename is invalid/,
  );
});

test("queue mutations remain synchronous while a delayed provider call is active", async () => {
  const plane = new RuntimeControlPlane({
    storage: new MemoryStorage(),
    randomId: ids("reservation", "auto"),
  });
  plane.beginTurn("chat-a", "turn-1");
  const provider = deferred();
  const running = plane.runProvider(
    { context: "chat-a", turn_id: "turn-1" },
    () => provider.promise,
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(
    plane.queueAdd({ context: "chat-a", text: "while running", item_id: "queued" }),
    { ok: true, item_id: "queued", queue_length: 1 },
  );
  assert.deepEqual(
    plane.queueRemove({ context: "chat-a", item_id: "queued" }),
    { ok: true, remaining: 0 },
  );
  provider.resolve("done");
  assert.equal(await running, "done");
  assert.equal(plane.finishTurn("chat-a", "turn-1"), true);
});

test("pause responds immediately, holds a delayed provider continuation, and resume releases it", async () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  plane.beginTurn("chat-a", "turn-1");
  const provider = deferred();
  let settled = false;
  const result = plane
    .runProvider({ context: "chat-a", turn_id: "turn-1" }, () => provider.promise)
    .then((value) => {
      settled = true;
      return value;
    });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(plane.pause("chat-a", true), { ok: true, paused: true, active: true });
  provider.resolve("provider-result");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(plane.overlaySnapshot(turnSnapshot()).contexts[0].paused, true);

  assert.deepEqual(plane.pause("chat-a", false), { ok: true, paused: false, active: true });
  assert.equal(await result, "provider-result");
  assert.equal(settled, true);
  assert.equal(plane.finishTurn("chat-a", "turn-1"), true);
});

test("pause before a provider boundary prevents the provider call until resume", async () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  plane.beginTurn("chat-a", "turn-1");
  plane.pause("chat-a", true);
  let calls = 0;
  const result = plane.runProvider({ context: "chat-a", turn_id: "turn-1" }, async () => {
    calls += 1;
    return "continued";
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  plane.pause("chat-a", false);
  assert.equal(await result, "continued");
  assert.equal(calls, 1);
});

test("nudge cancels only the matching turn before a late provider reply arrives", async () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  plane.beginTurn("chat-a", "turn-1");
  const provider = deferred();
  const running = plane.runProvider(
    { context: "chat-a", turn_id: "turn-1" },
    () => provider.promise,
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.throws(() => plane.pause("chat-b", true), /No active provider turn/);
  assert.throws(() => plane.nudge("chat-a", "turn-2"), /No matching active provider turn/);
  assert.deepEqual(plane.nudge("chat-a", "turn-1"), {
    ok: true,
    context: "chat-a",
    turn_id: "turn-1",
    nudged: true,
    continuation_queued: true,
  });
  assert.deepEqual(plane.nudge("chat-a", "turn-1"), {
    ok: true,
    context: "chat-a",
    turn_id: "turn-1",
    nudged: true,
    continuation_queued: false,
  });
  await assert.rejects(running, (error) => error.name === "AbortError");

  const afterNudge = plane.overlaySnapshot(turnSnapshot());
  assert.equal(afterNudge.contexts[0].running, false);
  assert.equal(afterNudge.contexts[0].paused, false);
  assert.equal(afterNudge.log_progress, "Waiting for input");
  provider.resolve("late-provider-reply");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(plane.finishTurn("chat-a", "turn-1"), true);
  assert.throws(() => plane.nudge("chat-a", "turn-1"), /No matching active provider turn/);
});

test("snapshots expose bounded public queues without mutating worker data", () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  plane.queueAdd({ context: "chat-a", item_id: "one", text: "visible" });
  const source = turnSnapshot();
  const output = plane.overlaySnapshot(source);
  assert.equal(source.contexts[0].message_queue, undefined);
  assert.deepEqual(output.contexts[0].message_queue, [
    { id: "one", seq: 1, text: "visible", attachments: [], attachment_count: 0 },
  ]);
  assert.deepEqual(output.contexts[1].message_queue, []);

  plane.queueAdd({ context: "chat-a", item_id: "long", text: "x".repeat(101) });
  assert.equal(
    plane.overlaySnapshot(source).contexts[0].message_queue[1].text,
    "x".repeat(100) + "...",
  );
});

test("orphan worker running flags never expose pause without an owned turn", () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });
  const source = turnSnapshot();
  source.contexts[0].running = true;
  source.contexts[0].paused = true;
  source.paused = true;
  source.log_progress = "Agent working…";
  source.log_progress_active = true;

  const output = plane.overlaySnapshot(source);
  assert.equal(output.contexts[0].running, false);
  assert.equal(output.contexts[0].paused, false);
  assert.equal(output.paused, false);
  assert.equal(output.log_progress, "Waiting for input");
  assert.equal(output.log_progress_active, false);
});

test("each completed turn clears the shared active state before the next turn", () => {
  const plane = new RuntimeControlPlane({ storage: new MemoryStorage() });

  plane.beginTurn("chat-a", "turn-1");
  plane.pause("chat-a", true);
  assert.equal(plane.overlaySnapshot(turnSnapshot()).log_progress_active, true);
  assert.equal(plane.finishTurn("chat-a", "turn-1"), true);
  const firstSettled = plane.overlaySnapshot(turnSnapshot());
  assert.equal(firstSettled.paused, false);
  assert.equal(firstSettled.log_progress_active, false);
  assert.equal(firstSettled.contexts[0].running, false);

  plane.beginTurn("chat-a", "turn-2");
  assert.equal(plane.overlaySnapshot(turnSnapshot()).log_progress_active, true);
  assert.equal(plane.finishTurn("chat-a", "turn-2"), true);
  const secondSettled = plane.overlaySnapshot(turnSnapshot());
  assert.equal(secondSettled.paused, false);
  assert.equal(secondSettled.log_progress_active, false);
  assert.equal(secondSettled.contexts[0].running, false);
});

test("queued upload bytes are bounded, collision-safe, and explicitly session-only", () => {
  const storage = new MemoryStorage();
  const plane = new RuntimeControlPlane({ storage });
  const filenames = plane.stageUploads([
    { filename: "notes.txt", relativePath: "alpha/notes.txt", mimeType: "text/plain", data: new Uint8Array([1, 2]) },
    { filename: "notes.txt", relativePath: "beta/notes.txt", mimeType: "text/plain", data: new Uint8Array([3]) },
  ]);
  assert.deepEqual(filenames, ["notes.txt", "notes-1.txt"]);
  assert.deepEqual(
    plane.uploadRecords(filenames).map((record) => [...record.data]),
    [[1, 2], [3]],
  );
  assert.deepEqual(
    plane.uploadRecords(filenames).map((record) => record.relativePath),
    ["alpha/notes.txt", "beta/notes.txt"],
  );
  assert.equal(storage.getItem(RUNTIME_CONTROL_STORAGE_KEY), null);
  plane.queueAdd({ context: "chat-a", item_id: "folder", text: "inspect", attachments: filenames });
  assert.deepEqual(
    plane.overlaySnapshot(turnSnapshot()).contexts[0].message_queue[0].attachments,
    ["alpha/notes.txt", "beta/notes.txt"],
  );
  assert.throws(
    () => plane.stageUploads([{ filename: "../escape", data: new Uint8Array() }]),
    /filename is invalid/,
  );
  assert.throws(
    () => plane.stageUploads([{ filename: "safe.txt", relativePath: "../safe.txt", data: new Uint8Array() }]),
    /relative path is invalid/,
  );
  assert.throws(
    () => plane.stageUploads([{
      filename: "large.bin",
      data: new Uint8Array(RUNTIME_CONTROL_LIMITS.sessionUploadFileBytes + 1),
    }]),
    (error) => error instanceof RuntimeControlError && error.status === 413,
  );

  const reloaded = new RuntimeControlPlane({ storage });
  assert.throws(
    () => reloaded.uploadRecords(["notes.txt"]),
    (error) => error instanceof RuntimeControlError && error.status === 409,
  );
  plane.releaseUploads(filenames);
  assert.throws(() => plane.uploadRecords(["notes.txt"]), /no longer available/);
});
