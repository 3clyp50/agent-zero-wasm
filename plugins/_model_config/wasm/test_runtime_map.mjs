import assert from "node:assert/strict";
import test from "node:test";

import { PresetStore } from "./presets.js";
import { RuntimeModelMap, createRuntimeModelMap, getModelLeafName } from "./runtime-map.js";

test("model_config_get exposes the public WASM shape without credential state", () => {
  const adapter = createRuntimeModelMap();
  const response = adapter.modelConfigGet();

  assert.deepEqual(Object.keys(response), [
    "config",
    "chat_providers",
    "embedding_providers",
    "chat_provider_details",
    "embedding_provider_details",
    "model_configured",
    "model_configured_label",
    "presets",
    "configured_preset",
    "selected_preset",
    "effective_preset",
  ]);
  assert.equal(response.config.model_preset, "WebAssembly Offline");
  assert.equal(response.config.chat_model.provider, "wasm");
  assert.equal(response.config.utility_model.name, "agent-zero-wasm-demo");
  assert.equal(response.config.allow_chat_override, true);
  assert.equal(response.model_configured, true);
  assert.ok(response.chat_providers.some((provider) => provider.value === "openrouter"));
  assert.ok(!response.chat_providers.some((provider) => provider.value === "codex_oauth"));
  assert.ok(!response.embedding_providers.some((provider) => provider.value === "wasm"));
  assert.equal(response.chat_providers.find((provider) => provider.value === "openrouter").api_key_mode, "required");
  assert.equal(response.chat_provider_details.find((provider) => provider.value === "codex_oauth").api_key_mode, "oauth");
  assert.doesNotMatch(JSON.stringify(response), /"(?:api_key|authorization|token|password)"\s*:/i);
});

test("model_config_set preserves advanced fields and delegates strict bounds to PresetStore", () => {
  const adapter = createRuntimeModelMap();
  const config = {
    model_preset: "WebAssembly Offline",
    chat_model: {
      provider: "openrouter",
      name: "manual/vendor-model",
      api_base: "https://openrouter.ai/api/v1",
      ctx_length: 262144,
      ctx_history: 0.55,
      vision: true,
      max_embeds: 17,
      rl_requests: 11,
      rl_input: 123456,
      rl_output: 654321,
      kwargs: { temperature: 0.2, response_format: { type: "json_object" } },
    },
    utility_model: {
      provider: "openrouter",
      name: "manual/utility-model",
      api_base: "",
      ctx_length: 128000,
      ctx_input: 0.62,
      rl_requests: 7,
      rl_input: 9000,
      rl_output: 5000,
      kwargs: { temperature: 0 },
    },
    embedding_model: {
      provider: "huggingface",
      name: "sentence-transformers/custom",
      api_base: "https://example.test/v1",
      rl_requests: 3,
      rl_input: 4096,
      kwargs: { normalize_embeddings: true },
    },
  };

  assert.deepEqual(adapter.modelConfigSet({ config }), { ok: true, preset_name: "WebAssembly Offline" });
  const saved = adapter.modelConfigGet().config;
  assert.deepEqual(saved.chat_model, config.chat_model);
  assert.deepEqual(saved.utility_model, config.utility_model);
  assert.deepEqual(saved.embedding_model, config.embedding_model);

  assert.throws(() => adapter.modelConfigSet({
    config: { ...config, chat_model: { ...config.chat_model, ctx_history: 1.01 } },
  }), /between 0 and 1/);
  assert.throws(() => adapter.modelConfigSet({
    config: { ...config, chat_model: { ...config.chat_model, ctx_length: 1_000_000_001 } },
  }), /bounded integer/);
});

test("preset selection respects global and named scopes", () => {
  const store = new PresetStore();
  const adapter = new RuntimeModelMap({ presetStore: store });
  store.select("Efficiency", "project:alpha");

  assert.equal(adapter.modelConfigGet().configured_preset, "WebAssembly Offline");
  const project = adapter.modelConfigGet({ scope: "project:alpha" });
  assert.equal(project.configured_preset, "Efficiency");
  assert.equal(project.selected_preset, "Efficiency");
  assert.equal(project.config.chat_model.name, "z-ai/glm-5.2");
});

test("preset resolution replaces kwargs and inherits omitted slot fields", () => {
  const adapter = createRuntimeModelMap();
  adapter.modelConfigSet({
    preset_name: "Default",
    config: {
      chat_model: {
        provider: "openrouter",
        name: "base/model",
        api_base: "",
        ctx_length: 222222,
        ctx_history: 0.7,
        vision: true,
        max_embeds: 10,
        rl_requests: 0,
        rl_input: 0,
        rl_output: 0,
        kwargs: { stale: true },
      },
    },
  });
  adapter.presetStore.select("Efficiency");
  const config = adapter.modelConfigGet().config;
  assert.equal(config.chat_model.ctx_length, 128000);
  assert.deepEqual(config.chat_model.kwargs, {});
  assert.equal(config.embedding_model.provider, "huggingface");
});

test("model_override implements get, set_preset, manual set, and clear shapes", () => {
  const adapter = createRuntimeModelMap();
  assert.deepEqual(adapter.modelOverride({ context_id: "chat-1" }), {
    override: null,
    allowed: true,
    configured_preset: "WebAssembly Offline",
    effective_preset: "WebAssembly Offline",
  });

  assert.deepEqual(adapter.modelOverride({
    context_id: "chat-1",
    action: "set_preset",
    preset_name: "Power",
  }), { ok: true, preset_name: "Power" });
  assert.equal(adapter.modelOverride({ context_id: "chat-1" }).effective_preset, "Power");
  assert.equal(adapter.modelConfigGet({ context_id: "chat-1" }).config.chat_model.name, "openai/gpt-5.6-sol");

  const set = adapter.modelOverride({
    context_id: "chat-1",
    action: "set",
    override: {
      chat: {
        provider: "other",
        name: "manual/private-model-name",
        api_base: "https://models.example.test/v1",
        ctx_length: 4096,
        ctx_history: 0.5,
        vision: false,
        max_embeds: 0,
        rl_requests: 4,
        rl_input: 1000,
        rl_output: 500,
        kwargs: { temperature: 0.4 },
      },
    },
  });
  assert.equal(set.ok, true);
  assert.equal(set.override.chat.name, "manual/private-model-name");
  assert.equal(adapter.switcherView({ context_id: "chat-1" }).label, "Custom private-model-name");
  assert.deepEqual(adapter.modelOverride({ context_id: "chat-1", action: "clear" }), {
    ok: true,
    override: null,
    effective_preset: "WebAssembly Offline",
  });
});

test("switcher view exposes leaf names, summaries, and configured/effective preset state", () => {
  const adapter = createRuntimeModelMap();
  adapter.modelOverride({ context_id: "chat-2", action: "set_preset", preset_name: "Efficiency" });
  const view = adapter.switcherView({ context_id: "chat-2" });

  assert.equal(view.allowed, true);
  assert.equal(view.configuredPreset, "WebAssembly Offline");
  assert.equal(view.effectivePreset, "Efficiency");
  assert.equal(view.label, "Efficiency glm-5.2");
  assert.equal(view.activeModels.main.name, "z-ai/glm-5.2");
  assert.equal(view.summaries.find((item) => item.name === "Power").models.main.leaf_name, "gpt-5.6-sol");
  assert.equal(getModelLeafName("org/family/model"), "model");
});

test("offline execution is exact and optional embedding remains disabled", () => {
  const plan = createRuntimeModelMap().executionPlan();
  assert.equal(plan.executable, true);
  for (const slot of [plan.slots.main, plan.slots.utility]) {
    assert.equal(slot.transport, "wasm-worker");
    assert.equal(slot.api_base, "mock://agent-zero");
    assert.equal(slot.model, "agent-zero-wasm-demo");
  }
  assert.equal(plan.slots.embedding.enabled, false);
  assert.equal(plan.slots.embedding.executable, false);
});

test("OAuth and conditional providers are honestly gated", () => {
  const adapter = createRuntimeModelMap();
  adapter.modelOverride({
    context_id: "gated",
    action: "set",
    override: { provider: "codex_oauth", name: "gpt-account", api_base: "" },
  });
  let plan = adapter.executionPlan({ context_id: "gated" });
  assert.equal(plan.slots.main.executable, false);
  assert.equal(plan.slots.main.capability, "oauth-backend-unavailable");

  adapter.modelOverride({
    context_id: "gated",
    action: "set",
    override: { provider: "openrouter", name: "openai/gpt-5.6-terra", api_base: "" },
  });
  plan = adapter.executionPlan({ context_id: "gated" });
  assert.equal(plan.slots.main.executable, false);
  assert.equal(plan.slots.main.capability, "browser-cors");
});

test("an injected public runtime capability can enable a provider transport", () => {
  const calls = [];
  const adapter = createRuntimeModelMap({
    providerCapability(request) {
      calls.push(request);
      return { available: true, capability: "browser-fetch", transport: "provider-worker" };
    },
  });
  adapter.presetStore.select("Power");
  const plan = adapter.executionPlan();

  assert.equal(plan.executable, true);
  assert.equal(plan.slots.main.transport, "provider-worker");
  assert.equal(calls[0].provider.value, "openrouter");
  assert.doesNotMatch(JSON.stringify(calls), /"(?:api_key|authorization|token|password)"\s*:|host\.docker\.internal/i);
});

test("credentials, unsafe URLs, Docker aliases, and callback leakage are rejected", () => {
  const adapter = createRuntimeModelMap();
  assert.throws(() => adapter.modelConfigSet({ config: { chat_model: { provider: "openai", name: "x", api_key: "no" } } }), /credential fields/);
  assert.throws(() => adapter.modelOverride({ context_id: "x", action: "set", override: { provider: "openai", name: "x", kwargs: { access_token: "no" } } }), /credential fields/);
  assert.throws(() => adapter.modelOverride({ context_id: "x", action: "set", override: { provider: "ollama", name: "x", api_base: "http:\/\/host.docker.internal:11434" } }), /Docker host alias/);
  assert.throws(() => adapter.modelOverride({ context_id: "x", action: "set", override: { provider: "other", name: "x", api_base: "file:\/\/\/tmp/model" } }), /protocol is not allowed/);

  const leaking = createRuntimeModelMap({ providerCapability: () => ({ available: true, token: "no" }) });
  leaking.presetStore.select("Power");
  assert.throws(() => leaking.executionPlan(), /credential fields/);
});
