import assert from "node:assert/strict";
import test from "node:test";

import {
  CATALOG_PRESETS,
  PRESET_SCHEMA_VERSION,
  PRESET_STORAGE_KEY,
  PresetStore,
  SOURCE_FALLBACK_PRESETS,
  redactSecrets,
} from "./presets.js";

class MemoryStorage {
  constructor(entries = {}) {
    this.values = new Map(Object.entries(entries));
  }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

function store(storage = new MemoryStorage()) {
  return new PresetStore({ storage });
}

test("catalog is canonical, deeply immutable, and keeps upstream Default first", () => {
  assert.equal(SOURCE_FALLBACK_PRESETS, CATALOG_PRESETS);
  assert.deepEqual(SOURCE_FALLBACK_PRESETS.map((preset) => preset.name), [
    "Default", "WebAssembly Offline", "Efficiency", "Power",
  ]);
  assert.ok(Object.isFrozen(SOURCE_FALLBACK_PRESETS));
  assert.ok(Object.isFrozen(SOURCE_FALLBACK_PRESETS[0].chat.kwargs));
  assert.equal(SOURCE_FALLBACK_PRESETS[0].chat.name, "openai/gpt-5.6-terra");
  assert.equal(SOURCE_FALLBACK_PRESETS[0].utility.name, "google/gemini-3.1-flash-lite");
  assert.equal(
    SOURCE_FALLBACK_PRESETS[0].embedding.name,
    "sentence-transformers/all-MiniLM-L6-v2",
  );
  assert.equal(SOURCE_FALLBACK_PRESETS[1].chat.name, "agent-zero-wasm-demo");
  assert.equal(SOURCE_FALLBACK_PRESETS[2].chat.name, "z-ai/glm-5.2");
  assert.equal(SOURCE_FALLBACK_PRESETS[2].utility.name, "deepseek/deepseek-v4-flash");
  assert.equal(SOURCE_FALLBACK_PRESETS[3].chat.name, "openai/gpt-5.6-sol");
  assert.equal(SOURCE_FALLBACK_PRESETS[3].utility.name, "openai/gpt-5.6-luna");
  assert.throws(() => { SOURCE_FALLBACK_PRESETS[0].name = "Changed"; }, TypeError);
});

test("first boot returns clones and persists only a versioned non-secret envelope", () => {
  const storage = new MemoryStorage();
  const presets = store(storage);
  assert.equal(presets.exportEnvelope().version, PRESET_SCHEMA_VERSION);
  assert.equal(presets.list()[0].name, "Default");
  assert.equal(presets.selected(), "WebAssembly Offline");
  presets.list()[0].chat.name = "mutated-clone";
  assert.equal(presets.get("Default").chat.name, "openai/gpt-5.6-terra");
  const raw = storage.getItem(PRESET_STORAGE_KEY);
  assert.match(raw, /"version":1/);
  assert.doesNotMatch(raw, /api.?key|secret|password|access.?token/i);
});

test("CRUD is case-insensitive, Default identity is immutable, and rename repairs references", () => {
  const presets = store();
  presets.add({ name: "Research", chat: { provider: "wasm", name: "r", kwargs: {} } });
  assert.throws(() => presets.add({ name: "research" }), /unique/);
  presets.select("RESEARCH");
  presets.select("Research", "project:one");
  assert.equal(presets.rename("research", "Deep Research"), "Deep Research");
  assert.equal(presets.selected(), "Deep Research");
  assert.equal(presets.selected("project:one"), "Deep Research");
  assert.throws(() => presets.rename("Default", "Base"), /cannot be renamed/);
  assert.throws(() => presets.delete("default"), /cannot be deleted/);
  assert.equal(presets.delete("missing"), false);
});

test("delete repairs global and scoped selection while clearSelection restores global inheritance", () => {
  const presets = store();
  presets.select("Power");
  presets.select("Power", "chat:1");
  assert.equal(presets.delete("POWER"), true);
  assert.equal(presets.selected(), "Default");
  assert.equal(presets.selected("chat:1"), "Default");
  presets.select("Efficiency");
  presets.select("Default", "chat:1");
  assert.equal(presets.selected("chat:1"), "Default");
  assert.equal(presets.clearSelection("chat:1"), true);
  assert.equal(presets.selected("chat:1"), "Efficiency");
});

test("resolve inherits omitted slots and replaces or clears kwargs for an overridden slot", () => {
  const presets = store();
  presets.update("Default", {
    chat: { ...presets.get("Default").chat, kwargs: { provider_only: true, temperature: 0.1 } },
  });
  presets.add({
    name: "Replace",
    chat: { name: "replacement", kwargs: { temperature: 0.9 } },
  });
  presets.add({ name: "Clear", chat: { name: "cleared" } });

  const replacement = presets.resolve("Replace");
  assert.equal(replacement.chat.provider, "openrouter");
  assert.deepEqual(replacement.chat.kwargs, { temperature: 0.9 });
  assert.equal(replacement.utility.name, "google/gemini-3.1-flash-lite");
  assert.deepEqual(presets.resolve("Clear").chat.kwargs, {});
  assert.equal(presets.resolve("missing").name, "Default");
});

test("reset restores all source fallbacks and repairs selections", () => {
  const presets = store();
  presets.add({ name: "Temporary" });
  presets.select("Temporary");
  presets.select("Temporary", "agent:test");
  assert.deepEqual(presets.reset().map((preset) => preset.name), [
    "Default", "WebAssembly Offline", "Efficiency", "Power",
  ]);
  assert.equal(presets.selected(), "WebAssembly Offline");
  assert.equal(presets.selected("agent:test"), "WebAssembly Offline");
});

test("legacy arrays and version zero envelopes migrate safely", () => {
  const arrayStorage = new MemoryStorage({
    [PRESET_STORAGE_KEY]: JSON.stringify([
      SOURCE_FALLBACK_PRESETS[0],
      { name: "Legacy", chat: { name: "legacy", kwargs: {} } },
    ]),
  });
  const migratedArray = store(arrayStorage);
  assert.equal(migratedArray.get("Legacy").chat.name, "legacy");
  assert.equal(JSON.parse(arrayStorage.getItem(PRESET_STORAGE_KEY)).version, PRESET_SCHEMA_VERSION);

  const v0Storage = new MemoryStorage({
    [PRESET_STORAGE_KEY]: JSON.stringify({
      version: 0,
      presets: [SOURCE_FALLBACK_PRESETS[0], { name: "Old" }],
      selected: "Old",
      scopes: { "project:x": "Old", "chat:lost": "Missing" },
    }),
  });
  const migratedV0 = store(v0Storage);
  assert.equal(migratedV0.selected(), "Old");
  assert.equal(migratedV0.selected("project:x"), "Old");
  assert.equal(migratedV0.selected("chat:lost"), "Default");
});

test("legacy lowercase default is canonicalized without creating a duplicate", () => {
  const storage = new MemoryStorage({
    [PRESET_STORAGE_KEY]: JSON.stringify({
      version: 0,
      presets: [
        { ...SOURCE_FALLBACK_PRESETS[0], name: "default" },
        { name: "Custom" },
      ],
      selected: "DEFAULT",
    }),
  });
  const presets = store(storage);
  assert.equal(presets.list()[0].name, "Default");
  assert.equal(
    presets.list().filter((preset) => preset.name.toLowerCase() === "default").length,
    1,
  );
  assert.equal(presets.selected(), "Default");
});

test("corrupt, oversized, malformed, and future storage recover to source fallbacks", () => {
  for (const raw of [
    "{broken",
    "x".repeat(128 * 1024 + 1),
    JSON.stringify({ version: 999, presets: [] }),
    JSON.stringify({ version: 1, presets: "not-an-array" }),
  ]) {
    const presets = store(new MemoryStorage({ [PRESET_STORAGE_KEY]: raw }));
    assert.deepEqual(presets.list().map((preset) => preset.name), [
      "Default", "WebAssembly Offline", "Efficiency", "Power",
    ]);
    assert.equal(presets.lastError, "storage_invalid");
    assert.equal(JSON.parse(presets.storage.getItem(PRESET_STORAGE_KEY)).version, PRESET_SCHEMA_VERSION);
  }
});

test("collection size limit is measured as UTF-8 bytes", () => {
  const presets = store();
  assert.throws(
    () => presets.add({ name: "Unicode", chat: { kwargs: { note: "🌌".repeat(40_000) } } }),
    /too long|too large/,
  );
});

test("storage read/write exceptions never prevent an in-memory safe store", () => {
  const readFailure = new PresetStore({
    storage: { getItem() { throw new Error("private mode"); }, setItem() {} },
  });
  assert.equal(readFailure.get("Default").name, "Default");
  assert.equal(readFailure.lastError, "storage_read");

  const writeFailure = new PresetStore({
    storage: { getItem() { return null; }, setItem() { throw new Error("quota"); } },
  });
  assert.doesNotThrow(() => writeFailure.add({ name: "Memory only" }));
  assert.equal(writeFailure.get("Memory only").name, "Memory only");
  assert.equal(writeFailure.lastError, "storage_write");
  assert.equal(writeFailure.persistent, false);
});

test("new preset data recursively rejects credential fields and endpoint credential parameters", () => {
  const presets = store();
  for (const bad of [
    { name: "Key", chat: { kwargs: { api_key: "sk-live" } } },
    { name: "Token", chat: { kwargs: { nested: { accessToken: "live" } } } },
    { name: "Password", chat: { kwargs: { password: "live" } } },
    { name: "Secret", chat: { kwargs: { client_secret: "live" } } },
    { name: "URL", chat: { api_base: "https://example.test/v1?token=live" } },
  ]) {
    assert.throws(() => presets.add(bad), /Credential|credential/);
  }
  assert.equal(JSON.stringify(presets.exportEnvelope()).includes("sk-live"), false);
});

test("stored legacy secrets are recursively redacted and never emitted or persisted", () => {
  const storage = new MemoryStorage({
    [PRESET_STORAGE_KEY]: JSON.stringify({
      version: 0,
      presets: [
        {
          ...SOURCE_FALLBACK_PRESETS[0],
          api_key: "top-secret",
          chat: {
            ...SOURCE_FALLBACK_PRESETS[0].chat,
            kwargs: { temperature: 0.4, nested: { token: "nested-secret", keep: true } },
          },
        },
        { name: "Safe", password: "secret", chat: { name: "safe", kwargs: {} } },
      ],
    }),
  });
  const presets = store(storage);
  const emitted = JSON.stringify(presets.exportEnvelope());
  assert.doesNotMatch(emitted, /top-secret|nested-secret|"password"|"token"|api_key/);
  assert.equal(presets.get("Default").chat.kwargs.nested.keep, true);
  assert.equal(presets.get("Safe").name, "Safe");
  assert.equal(storage.getItem(PRESET_STORAGE_KEY), emitted);
});

test("redactSecrets returns a copy and handles nested arrays without exposing values", () => {
  const input = { keep: 1, nested: [{ apiKey: "secret", keep: 2 }] };
  assert.deepEqual(redactSecrets(input), { keep: 1, nested: [{ keep: 2 }] });
  assert.equal(input.nested[0].apiKey, "secret");
});

test("strict schema rejects unknown fields, invalid values, cycles, and oversized collections", () => {
  const presets = store();
  assert.throws(() => presets.add({ name: "Unknown", extra: true }), /Unsupported preset field/);
  assert.throws(() => presets.add({ name: "Model", chat: { unknown: true } }), /Unsupported model field/);
  assert.throws(() => presets.add({ name: "Ratio", chat: { ctx_history: 2 } }), /between 0 and 1/);
  assert.throws(() => presets.add({ name: "URL", chat: { api_base: "relative/path" } }), /absolute URL/);
  assert.throws(() => presets.add({ name: "Control\nName" }), /control/);
  const cyclic = { name: "Cycle", chat: { kwargs: {} } };
  cyclic.chat.kwargs.self = cyclic;
  assert.throws(() => presets.add(cyclic), /cycles/);

  for (let index = presets.list().length; index < 32; index += 1) {
    presets.add({ name: `P${index}` });
  }
  assert.throws(() => presets.add({ name: "Too many" }), /limit/);
});

test("scope validation and count bounds prevent unbounded or unsafe override keys", () => {
  const presets = store();
  assert.throws(() => presets.select("Default", "x".repeat(129)), /Invalid preset scope/);
  assert.throws(() => presets.select("Default", "__proto__"), /Invalid preset scope/);
  for (let index = 0; index < 512; index += 1) presets.select("Default", `scope:${index}`);
  assert.throws(() => presets.select("Default", "scope:overflow"), /scope limit/);
});
