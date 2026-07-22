import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createModelConfigApi } from "./api.js";
import { PROVIDER_CALL_TYPES } from "./provider-contract.js";

class MemoryStorage {
  constructor(raw = null) {
    this.raw = raw;
  }
  getItem() {
    return this.raw;
  }
  setItem(_key, value) {
    this.raw = value;
  }
}

function workerHarness({ searchError = null, searchReply = null } = {}) {
  const calls = [];
  const keys = new Map();
  const callProvider = async (type, payload) => {
    calls.push({ type, snapshot: structuredClone(payload), reference: payload });
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: keys.has(payload.provider) };
    }
    if (type === PROVIDER_CALL_TYPES.KEY_SET) {
      keys.set(payload.provider, payload.secret);
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    if (type === PROVIDER_CALL_TYPES.KEY_CLEAR) {
      keys.delete(payload.provider);
      return { ok: true, provider: payload.provider, hasKey: false };
    }
    if (searchError) throw searchError;
    return searchReply || { ok: true, provider: payload.provider, models: ["custom/model"], source: "provider", error: "" };
  };
  return { calls, keys, callProvider };
}

test("fixed allowlist returns exact envelopes and rejects malformed bodies", async () => {
  const worker = workerHarness();
  const api = createModelConfigApi({ callProvider: worker.callProvider });

  assert.deepEqual(await api.dispatch("unknown", {}), {
    status: 404,
    body: { ok: false, error: "Model configuration endpoint not found." },
  });
  assert.equal((await api.dispatch("model_config_get", [])).status, 400);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal((await api.dispatch("model_config_get", cyclic)).status, 400);
  assert.equal((await api.dispatch("model_search", { query: "x".repeat(20_000) })).status, 413);
  assert.equal((await api.dispatch("model_presets", { action: "unknown" })).status, 400);

  const fullPath = await api.dispatch("/api/plugins/_model_config/model_config_get", {});
  assert.equal(fullPath.status, 200);
  assert.equal(fullPath.body.config.model_preset, "WebAssembly Offline");
  assert.equal(fullPath.body.model_configured, true);
  assert.equal(typeof fullPath.body.api_key_status.openai, "boolean");
  assert.equal("codex_oauth" in fullPath.body.api_key_status, false);
});

test("all public endpoint success shapes delegate to the existing modules", async () => {
  const worker = workerHarness();
  const applied = [];
  const api = createModelConfigApi({
    callProvider: worker.callProvider,
    providerCapability: () => ({ available: true, capability: "browser-fetch", transport: "provider-worker" }),
    applyRuntimePlan: async (plan) => applied.push(plan),
  });

  let response = await api.dispatch("model_presets", { action: "get" });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.configured_preset, "WebAssembly Offline");

  response = await api.dispatch("model_presets", { action: "resolve", name: "Power" });
  assert.equal(response.body.preset.chat.name, "openai/gpt-5.6-sol");

  response = await api.dispatch("model_presets", { action: "select", name: "Power" });
  assert.deepEqual(response.body, { ok: true, selected_preset: "Power" });

  response = await api.dispatch("model_override", {
    context_id: "chat-1",
    action: "set_preset",
    preset_name: "Efficiency",
  });
  assert.deepEqual(response.body, { ok: true, preset_name: "Efficiency" });
  response = await api.dispatch("model_override", { context_id: "chat-1", action: "get" });
  assert.equal(response.body.effective_preset, "Efficiency");
  response = await api.dispatch("model_override", { context_id: "chat-1", action: "clear" });
  assert.equal(response.body.override, null);

  response = await api.dispatch("model_config_set", {
    preset_name: "WebAssembly Offline",
    config: { model_preset: "WebAssembly Offline" },
  });
  assert.deepEqual(response.body, { ok: true, preset_name: "WebAssembly Offline" });

  const searchesBeforeManualProvider = worker.calls.filter((call) => call.type === PROVIDER_CALL_TYPES.MODEL_SEARCH).length;
  response = await api.dispatch("model_search", { provider: "other", model_type: "chat", api_base: "https://example.test/v1" });
  assert.deepEqual(response.body.models, []);
  assert.equal(response.body.source, "manual");
  assert.equal(response.body.error, "This provider does not expose a model list. Enter its model name manually.");
  assert.equal(worker.calls.filter((call) => call.type === PROVIDER_CALL_TYPES.MODEL_SEARCH).length, searchesBeforeManualProvider);
  assert.equal(applied.length, 4);
  assert.ok(applied.every((plan) => !/secret|password|authorization/i.test(JSON.stringify(plan))));
});

test("preset save repairs renamed and deleted scoped/chat references", async () => {
  const api = createModelConfigApi({ callProvider: workerHarness().callProvider });
  const custom = {
    name: "Custom",
    chat: { provider: "wasm", name: "agent-zero-wasm-demo", api_base: "", kwargs: {} },
    utility: { provider: "wasm", name: "agent-zero-wasm-demo", api_base: "", kwargs: {} },
    embedding: { provider: "", name: "", api_base: "", kwargs: {} },
  };
  let response = await api.dispatch("model_presets", {
    action: "save",
    presets: [...api.presetStore.list(), custom],
  });
  assert.equal(response.status, 200);
  await api.dispatch("model_presets", { action: "select", name: "Custom", scope: "project:one" });
  await api.dispatch("model_override", { context_id: "chat-ref", action: "set_preset", preset_name: "Custom" });

  const renamed = api.presetStore.list().map((preset) => preset.name === "Custom" ? { ...preset, name: "Renamed" } : preset);
  response = await api.dispatch("model_presets", {
    action: "save",
    presets: renamed,
    renames: [{ from: "Custom", to: "Renamed" }],
  });
  assert.equal(response.status, 200);
  assert.equal(api.presetStore.selected("project:one"), "Renamed");
  assert.equal((await api.dispatch("model_override", { context_id: "chat-ref", action: "get" })).body.effective_preset, "Renamed");

  response = await api.dispatch("model_presets", {
    action: "save",
    presets: api.presetStore.list().filter((preset) => preset.name !== "Renamed"),
  });
  assert.equal(response.status, 200);
  assert.equal(api.presetStore.selected("project:one"), "Default");
  assert.equal((await api.dispatch("model_override", { context_id: "chat-ref", action: "get" })).body.effective_preset, "Default");
});

test("API key lifecycle is Worker-only, masked, transient, and reveal is zero-call", async () => {
  const secret = "sk-transient-value";
  const storage = new MemoryStorage();
  const worker = workerHarness();
  const api = createModelConfigApi({ storage, callProvider: worker.callProvider });

  let response = await api.dispatch("api_keys", { action: "set", keys: { openai: secret } });
  assert.deepEqual(response, { status: 200, body: { ok: true } });
  const setCall = worker.calls.find((call) => call.type === PROVIDER_CALL_TYPES.KEY_SET);
  assert.equal(setCall.snapshot.secret, secret);
  assert.equal(setCall.reference.secret, "");
  assert.doesNotMatch(storage.raw, new RegExp(secret));

  response = await api.dispatch("api_keys", { action: "get" });
  assert.equal(response.body.keys.openai.has_key, true);
  assert.equal(response.body.keys.openai.masked, "************");
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));

  const beforeReveal = worker.calls.length;
  response = await api.dispatch("api_keys", { action: "reveal", provider: "openai" });
  assert.equal(response.status, 403);
  assert.equal(response.body.ok, false);
  assert.equal(worker.calls.length, beforeReveal);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));

  response = await api.dispatch("api_keys", { action: "set", keys: { openai: "" } });
  assert.equal(response.body.ok, true);
  assert.equal(worker.keys.has("openai"), false);
});

test("search failures retain static fallback and never expose raw Worker errors", async () => {
  const leaked = "secret-upstream-cors-detail";
  const worker = workerHarness({ searchError: new Error(leaked) });
  worker.keys.set("openrouter", "worker-owned");
  const api = createModelConfigApi({ callProvider: worker.callProvider });
  const response = await api.dispatch("model_search", { provider: "openrouter", model_type: "chat" });

  assert.equal(response.status, 200);
  assert.equal(response.body.source, "static");
  assert.ok(response.body.models.includes("openai/gpt-5.6-sol"));
  assert.equal(response.body.error, "The provider endpoint could not be reached from this browser. Check the API base URL, that the endpoint is running, and its CORS policy; static catalog results may still be shown.");
  assert.doesNotMatch(JSON.stringify(response), new RegExp(leaked));

  const alias = await api.dispatch("model_search", {
    provider: "ollama",
    api_base: "http://host.docker.internal:11434",
  });
  assert.equal(alias.status, 400);
});

test("endpoint warnings use actionable browser failure copy", async () => {
  const worker = workerHarness({
    searchReply: { ok: true, provider: "ollama", models: [], source: "provider_endpoint", error: "raw CORS detail" },
  });
  const api = createModelConfigApi({ callProvider: worker.callProvider });
  const response = await api.dispatch("model_search", { provider: "ollama", api_base: "http://127.0.0.1:11434" });

  assert.equal(response.status, 200);
  assert.equal(response.body.error, "The provider endpoint could not be reached from this browser. Check the API base URL, that the endpoint is running, and its CORS policy; static catalog results may still be shown.");
  assert.doesNotMatch(response.body.error, /partial public results/i);
});

test("timeouts and malformed Worker replies become bounded public fallback states", async () => {
  const timeoutApi = createModelConfigApi({
    providerTimeoutMs: 10,
    callProvider: async (type, payload) => {
      if (type === PROVIDER_CALL_TYPES.KEY_STATUS) return { ok: true, provider: payload.provider, hasKey: true };
      return await new Promise(() => {});
    },
  });
  let response = await timeoutApi.dispatch("model_search", { provider: "openrouter" });
  assert.equal(response.status, 200);
  assert.equal(response.body.error, "The provider endpoint could not be reached from this browser. Check the API base URL, that the endpoint is running, and its CORS policy; static catalog results may still be shown.");
  assert.ok(response.body.error.length < 256);

  const malformedApi = createModelConfigApi({
    callProvider: async (type, payload) => type === PROVIDER_CALL_TYPES.KEY_STATUS
      ? { ok: true, provider: payload.provider, hasKey: true }
      : { ok: true, provider: payload.provider, models: "not-an-array", source: "provider", error: "" },
  });
  response = await malformedApi.dispatch("model_search", { provider: "openrouter" });
  assert.equal(response.body.error, "The provider endpoint could not be reached from this browser. Check the API base URL, that the endpoint is running, and its CORS policy; static catalog results may still be shown.");
  assert.equal(response.body.source, "static");
});

test("secret-like model fields and unsafe endpoints fail without response/storage leakage", async () => {
  const secret = "must-not-persist";
  const storage = new MemoryStorage();
  const api = createModelConfigApi({ storage, callProvider: workerHarness().callProvider });

  let response = await api.dispatch("model_override", {
    context_id: "bad",
    action: "set",
    override: { provider: "openai", name: "x", kwargs: { access_token: secret } },
  });
  assert.equal(response.status, 400);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));

  response = await api.dispatch("model_config_set", {
    config: { chat_model: { provider: "openai", name: "x", api_key: secret } },
  });
  assert.equal(response.status, 400);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));

  const presets = api.presetStore.list();
  presets[0].chat.kwargs = { password: secret };
  response = await api.dispatch("model_presets", { action: "save", presets });
  assert.equal(response.status, 400);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));
  assert.doesNotMatch(storage.raw, new RegExp(secret));

  response = await api.dispatch("model_override", {
    context_id: "alias",
    action: "set",
    override: { provider: "ollama", name: "x", api_base: "http://host.docker.internal:11434" },
  });
  assert.equal(response.status, 400);
});

test("corrupt storage recovers through PresetStore only", async () => {
  const storage = new MemoryStorage("{broken");
  const api = createModelConfigApi({ storage, callProvider: workerHarness().callProvider });
  const response = await api.dispatch("model_presets", { action: "get" });
  assert.equal(response.status, 200);
  assert.equal(response.body.presets[0].name, "Default");
  assert.doesNotThrow(() => JSON.parse(storage.raw));
});

test("standalone mixin clears accepted drafts and reveal cannot call or repopulate state", async () => {
  const source = await readFile(new URL("../webui/api-keys-mixin.js", import.meta.url), "utf8");
  const importLine = 'import { fetchApi } from "/js/api.js";';
  assert.ok(source.includes(importLine));
  const executable = source.replace(importLine, "const fetchApi = globalThis.__modelConfigFetchStub;");
  const requests = [];
  globalThis.__modelConfigFetchStub = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { json: async () => ({ ok: true }) };
  };
  const module = await import(`data:text/javascript;base64,${Buffer.from(executable).toString("base64")}`);
  const settings = { settings: { api_keys: { openai: "" } } };
  globalThis.Alpine = { store: () => settings };
  const state = {
    ...structuredClone(module.apiKeysState),
    ...module.apiKeysMethods,
    apiKeyValues: { openai: "sk-ui-transient" },
    apiKeyDirty: { openai: true },
    apiKeyStatus: { openai: false },
    allProviders: [{ value: "openai", label: "OpenAI", has_key: false }],
  };

  await state.saveApiKeys({ openai: "sk-ui-transient" });
  assert.equal(requests.length, 1);
  assert.equal(state.apiKeyValues.openai, "");
  assert.equal(state.apiKeyDirty.openai, false);
  assert.equal(state.apiKeyStatus.openai, true);
  assert.equal(settings.settings.api_keys.openai, "************");

  const beforeReveal = requests.length;
  assert.equal(await state.revealApiKey("openai"), "");
  assert.equal(requests.length, beforeReveal);
  assert.equal(state.apiKeyValues.openai, "");

  delete globalThis.__modelConfigFetchStub;
  delete globalThis.Alpine;
});
