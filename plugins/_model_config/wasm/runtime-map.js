import {
  CHAT_PROVIDERS,
  EMBEDDING_PROVIDERS,
  getProvider,
  getProviderOptions,
} from "./catalog.js";
import { PresetStore, createPresetStore } from "./presets.js";

const SLOT_DEFINITIONS = Object.freeze({
  main: Object.freeze({ preset: "chat", config: "chat_model", kind: "chat" }),
  utility: Object.freeze({ preset: "utility", config: "utility_model", kind: "chat" }),
  embedding: Object.freeze({ preset: "embedding", config: "embedding_model", kind: "embedding" }),
});

const CONFIG_TO_SLOT = Object.freeze(Object.fromEntries(
  Object.entries(SLOT_DEFINITIONS).map(([slot, definition]) => [definition.config, { slot, ...definition }]),
));

const SECRET_KEYS = new Set([
  "apikey",
  "apitoken",
  "authorization",
  "authentication",
  "clientsecret",
  "credential",
  "credentials",
  "password",
  "passwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
]);

function plainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizedKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSecretKey(value) {
  const key = normalizedKey(value);
  return SECRET_KEYS.has(key)
    || key.endsWith("apikey")
    || key.endsWith("secret")
    || key.endsWith("token")
    || key.endsWith("password");
}

function assertPublicData(value, label = "Model configuration", seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) throw new TypeError(`${label} must not contain cycles`);
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKey(key)) throw new TypeError(`${label} must not contain credential fields`);
    assertPublicData(child, label, seen);
  }
  seen.delete(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (plainObject(value)) {
    const result = {};
    for (const [key, child] of Object.entries(value)) result[key] = clone(child);
    return result;
  }
  return value;
}

function cleanScope(value) {
  const scope = String(value || "global").trim();
  if (!scope || scope.length > 128 || ["__proto__", "prototype", "constructor"].includes(scope)) {
    throw new TypeError("Invalid model configuration scope");
  }
  return scope;
}

function cleanContextId(value) {
  const contextId = String(value || "").trim();
  if (!contextId || contextId.length > 256 || /[\u0000-\u001f\u007f]/.test(contextId)) {
    throw new TypeError("Missing or invalid context_id");
  }
  return contextId;
}

function assertBrowserApiBases(value, label = "Model configuration") {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "api_base" && String(child || "").toLowerCase().includes("host.docker.internal")) {
      throw new TypeError(`${label} must use a browser-reachable API base, not a Docker host alias`);
    }
    assertBrowserApiBases(child, label);
  }
}

function publicProvider(provider) {
  return {
    value: provider.id,
    label: provider.name,
    kind: provider.kind,
    category: provider.category,
    litellm_provider: provider.litellmProvider,
    api_key_mode: provider.apiKeyMode,
    default_api_base: provider.defaultApiBase,
    availability: provider.availability,
    selectable: provider.selectable,
    gate: provider.gate,
    availability_reason: provider.availabilityReason,
  };
}

function publicProviderOption(option) {
  return {
    value: option.value,
    label: option.label,
    api_key_mode: option.api_key_mode,
    availability: option.availability,
    selectable: option.selectable,
    gate: option.gate,
  };
}

function presetToConfig(preset, presetName) {
  return {
    model_preset: presetName,
    chat_model: clone(preset.chat || {}),
    utility_model: clone(preset.utility || {}),
    embedding_model: clone(preset.embedding || {}),
    allow_chat_override: true,
  };
}

function modelIdentity(value) {
  if (!plainObject(value)) return null;
  const provider = String(value.provider || "").trim();
  const name = String(value.name || "").trim();
  if (!provider && !name) return null;
  return { provider, name };
}

export function getModelLeafName(value) {
  const name = String(typeof value === "string" ? value : value?.name || "").trim();
  if (!name) return "";
  return name.slice(name.lastIndexOf("/") + 1).trim() || name;
}

function normalizedManualOverride(value, basePreset) {
  if (!plainObject(value)) throw new TypeError("Missing or invalid override config");
  assertPublicData(value, "Model override");
  assertBrowserApiBases(value, "Model override");

  const rawSlots = ("chat" in value || "utility" in value || "embedding" in value)
    ? value
    : { chat: value };
  for (const key of Object.keys(rawSlots)) {
    if (!Object.values(SLOT_DEFINITIONS).some((definition) => definition.preset === key)) {
      throw new TypeError(`Unsupported model override field: ${key}`);
    }
  }

  const validator = new PresetStore({
    storage: null,
    sourcePresets: [
      { name: "Default", chat: basePreset.chat, utility: basePreset.utility, embedding: basePreset.embedding },
      { name: "Manual Override", ...clone(rawSlots) },
    ],
  });
  const normalized = validator.get("Manual Override");
  delete normalized.name;
  return normalized;
}

function effectiveManualPreset(basePreset, override) {
  const validator = new PresetStore({
    storage: null,
    sourcePresets: [
      { name: "Default", chat: basePreset.chat, utility: basePreset.utility, embedding: basePreset.embedding },
      { name: "Manual Override", ...clone(override) },
    ],
  });
  return validator.resolve("Manual Override");
}

function normalizeCapability(value, fallback) {
  if (value === undefined || value === null || value === false) return fallback;
  if (value === true) return { available: true, capability: "provider-runtime", transport: "runtime-worker", error: "" };
  if (!plainObject(value)) throw new TypeError("Provider capability callback must return a public object");
  assertPublicData(value, "Provider capability");
  for (const key of Object.keys(value)) {
    if (!["available", "capability", "transport", "error"].includes(key)) {
      throw new TypeError(`Unsupported provider capability field: ${key}`);
    }
  }
  const available = value.available === true;
  const bounded = (key, defaultValue = "") => {
    const result = String(value[key] ?? defaultValue);
    if (result.length > 512) throw new TypeError(`Provider capability ${key} is too long`);
    return result;
  };
  return {
    available,
    capability: bounded("capability", available ? "provider-runtime" : fallback.capability),
    transport: bounded("transport", available ? "runtime-worker" : ""),
    error: bounded("error", available ? "" : fallback.error),
  };
}

function slotSummary(slot, value) {
  return {
    slot,
    provider: String(value?.provider || "").trim(),
    name: String(value?.name || "").trim(),
    leaf_name: getModelLeafName(value),
  };
}

export class RuntimeModelMap {
  constructor({ presetStore = null, providerCapability = null } = {}) {
    if (presetStore !== null && !(presetStore instanceof PresetStore)) {
      throw new TypeError("presetStore must be a PresetStore");
    }
    if (providerCapability !== null && typeof providerCapability !== "function") {
      throw new TypeError("providerCapability must be a function");
    }
    this.presetStore = presetStore || createPresetStore();
    this.providerCapability = providerCapability;
    this.overrides = new Map();
  }

  _state({ scope = "global", contextId = "", chatOverride } = {}) {
    const normalizedScope = cleanScope(scope);
    const configuredPreset = this.presetStore.selected(normalizedScope);
    const configured = this.presetStore.resolve(configuredPreset);
    const storedOverride = contextId ? this.overrides.get(String(contextId).trim()) : null;
    const override = chatOverride === undefined ? storedOverride || null : chatOverride;
    if (override !== null) {
      assertPublicData(override, "Model override");
      assertBrowserApiBases(override, "Model override");
    }

    if (plainObject(override) && Object.prototype.hasOwnProperty.call(override, "preset_name")) {
      const requested = String(override.preset_name || "").trim();
      const selected = this.presetStore.get(requested);
      if (!selected) throw new RangeError(`Preset '${requested}' not found`);
      const effectivePreset = selected.name;
      return {
        scope: normalizedScope,
        configuredPreset,
        selectedPreset: effectivePreset,
        effectivePreset,
        effective: this.presetStore.resolve(effectivePreset),
        override: { preset_name: effectivePreset },
        source: "preset-override",
      };
    }

    if (override !== null) {
      const normalized = normalizedManualOverride(override, configured);
      return {
        scope: normalizedScope,
        configuredPreset,
        selectedPreset: configuredPreset,
        effectivePreset: configuredPreset,
        effective: effectiveManualPreset(configured, normalized),
        override: clone(normalized),
        source: "manual-override",
      };
    }

    return {
      scope: normalizedScope,
      configuredPreset,
      selectedPreset: configuredPreset,
      effectivePreset: configuredPreset,
      effective: configured,
      override: null,
      source: "configured-preset",
    };
  }

  modelConfigGet(input = {}) {
    assertPublicData(input, "model_config_get input");
    const contextId = String(input.context_id || input.contextId || "").trim();
    const state = this._state({
      scope: input.scope || "global",
      contextId,
      chatOverride: input.chat_override ?? input.chatOverride,
    });
    const config = presetToConfig(state.effective, state.effectivePreset);
    const chat = config.chat_model;
    const modelConfigured = Boolean(chat.provider && chat.name);
    const response = {
      config,
      chat_providers: getProviderOptions("chat", { includeUnavailable: false }).map(publicProviderOption),
      embedding_providers: getProviderOptions("embedding", { includeUnavailable: false }).map(publicProviderOption),
      chat_provider_details: CHAT_PROVIDERS.map(publicProvider),
      embedding_provider_details: EMBEDDING_PROVIDERS.map(publicProvider),
      model_configured: modelConfigured,
      model_configured_label: [chat.provider, chat.name].filter(Boolean).join(" / "),
      presets: this.presetStore.list(),
      configured_preset: state.configuredPreset,
      selected_preset: state.selectedPreset,
      effective_preset: state.effectivePreset,
    };
    assertPublicData(response, "model_config_get response");
    assertBrowserApiBases(response, "model_config_get response");
    return response;
  }

  modelConfigSet(input = {}, options = {}) {
    assertPublicData(input, "model_config_set input");
    assertPublicData(options, "model_config_set options");
    if (!plainObject(input.config)) throw new TypeError("Missing or invalid config");
    const scope = cleanScope(options.scope || input.scope || "global");
    const presetName = String(input.preset_name || input.config.model_preset || this.presetStore.selected(scope)).trim();
    const preset = this.presetStore.get(presetName);
    if (!preset) throw new RangeError(`Preset '${presetName}' not found`);

    const changes = {};
    for (const [key, value] of Object.entries(input.config)) {
      if (["model_preset", "allow_chat_override"].includes(key)) continue;
      const definition = CONFIG_TO_SLOT[key];
      if (!definition) throw new TypeError(`Unsupported model config field: ${key}`);
      changes[definition.preset] = clone(value);
    }
    assertBrowserApiBases(changes, "model_config_set input");
    if (Object.keys(changes).length) this.presetStore.update(preset.name, changes);
    const selected = this.presetStore.select(preset.name, scope);
    return { ok: true, preset_name: selected };
  }

  modelOverride(input = {}) {
    assertPublicData(input, "model_override input");
    const contextId = cleanContextId(input.context_id ?? input.contextId);
    const action = String(input.action || "get").trim();
    const scope = cleanScope(input.scope || "global");
    const configuredPreset = this.presetStore.selected(scope);

    if (action === "get") {
      const state = this._state({ scope, contextId });
      return {
        override: clone(state.override),
        allowed: true,
        configured_preset: configuredPreset,
        effective_preset: state.effectivePreset,
      };
    }

    if (action === "set_preset") {
      const requested = String(input.preset_name || "").trim();
      const preset = this.presetStore.get(requested);
      if (!preset) throw new RangeError(`Preset '${requested}' not found`);
      const override = { preset_name: preset.name };
      this.overrides.set(contextId, override);
      return { ok: true, preset_name: preset.name };
    }

    if (action === "set") {
      const base = this.presetStore.resolve(configuredPreset);
      const override = normalizedManualOverride(input.override, base);
      this.overrides.set(contextId, override);
      return { ok: true, override: clone(override) };
    }

    if (action === "clear") {
      this.overrides.delete(contextId);
      return { ok: true, override: null, effective_preset: configuredPreset };
    }

    throw new TypeError(`Unknown action: ${action}`);
  }

  switcherView(input = {}) {
    assertPublicData(input, "Switcher input");
    const state = this._state({
      scope: input.scope || "global",
      contextId: String(input.context_id || input.contextId || "").trim(),
      chatOverride: input.chat_override ?? input.chatOverride,
    });
    const manual = state.source === "manual-override";
    const activePreset = manual ? null : this.presetStore.resolve(state.effectivePreset);
    const active = state.effective;
    const presetName = state.effectivePreset || "Default";
    const mainLeaf = getModelLeafName(active.chat);
    const label = manual
      ? (mainLeaf ? `Custom ${mainLeaf}` : "Custom")
      : (mainLeaf ? `${presetName} ${mainLeaf}` : presetName);
    const presets = this.presetStore.list();
    const summaries = presets.map((preset) => {
      const resolved = this.presetStore.resolve(preset.name);
      return {
        name: preset.name,
        summary: [resolved.chat?.name, resolved.utility?.name].filter(Boolean).join(" / "),
        models: {
          main: slotSummary("main", resolved.chat),
          utility: slotSummary("utility", resolved.utility),
          embedding: slotSummary("embedding", resolved.embedding),
        },
      };
    });
    const result = {
      allowed: true,
      presets,
      override: clone(state.override),
      configuredPreset: state.configuredPreset,
      effectivePreset: state.effectivePreset,
      label,
      activePreset: activePreset ? clone(activePreset) : null,
      activeModels: {
        main: modelIdentity(active.chat),
        utility: modelIdentity(active.utility),
        embedding: modelIdentity(active.embedding),
      },
      summaries,
    };
    assertPublicData(result, "Switcher response");
    assertBrowserApiBases(result, "Switcher response");
    return result;
  }

  executionPlan(input = {}) {
    assertPublicData(input, "Runtime plan input");
    const state = this._state({
      scope: input.scope || "global",
      contextId: String(input.context_id || input.contextId || "").trim(),
      chatOverride: input.chat_override ?? input.chatOverride,
    });
    const slots = {};
    const errors = [];

    for (const [slot, definition] of Object.entries(SLOT_DEFINITIONS)) {
      const configured = clone(state.effective[definition.preset] || {});
      const requestedProvider = String(configured.provider || "").trim().toLowerCase();
      const requestedModel = String(configured.name || "").trim();
      const provider = requestedProvider ? getProvider(definition.kind, requestedProvider) : null;
      let apiBase = String(configured.api_base || provider?.defaultApiBase || "").trim();
      if (apiBase.toLowerCase().includes("host.docker.internal")) {
        throw new TypeError("Browser runtime plan contains a Docker host alias");
      }

      let executable = false;
      let capability = "not-configured";
      let transport = "";
      let error = "";
      let model = requestedModel;
      if (!requestedProvider && !requestedModel) {
        // Empty optional slots stay disabled.
      } else if (!provider) {
        capability = "unknown-provider";
        error = `Provider '${requestedProvider || "(missing)"}' is not in the browser catalog.`;
      } else if (!provider.selectable || provider.availability === "unavailable") {
        capability = provider.gate || "provider-unavailable";
        error = provider.availabilityReason || "Provider is unavailable in the browser runtime.";
      } else if (provider.id === "wasm" && definition.kind === "chat") {
        executable = true;
        capability = "wasm-offline";
        transport = "wasm-worker";
        apiBase = "mock://agent-zero";
        model = "agent-zero-wasm-demo";
      } else {
        const fallback = {
          available: false,
          capability: provider.gate || "provider-runtime-required",
          transport: "",
          error: provider.availabilityReason || "An injected browser runtime transport is required.",
        };
        const request = {
          slot,
          kind: definition.kind,
          provider: publicProvider(provider),
          model: { ...configured, provider: provider.id, name: requestedModel, api_base: apiBase },
        };
        assertPublicData(request, "Provider capability request");
        assertBrowserApiBases(request, "Provider capability request");
        const resolved = normalizeCapability(this.providerCapability?.(clone(request)), fallback);
        executable = resolved.available;
        capability = resolved.capability;
        transport = resolved.transport;
        error = resolved.error;
      }

      const planned = {
        slot,
        config_key: definition.config,
        kind: definition.kind,
        enabled: Boolean(requestedProvider || requestedModel),
        executable,
        capability,
        error,
        transport,
        provider: requestedProvider,
        model,
        api_base: apiBase,
        options: Object.fromEntries(Object.entries(configured).filter(([key]) => !["provider", "name", "api_base"].includes(key))),
      };
      slots[slot] = planned;
      if (planned.enabled && !planned.executable && planned.error) errors.push({ slot, capability, error });
    }

    const result = {
      configured_preset: state.configuredPreset,
      selected_preset: state.selectedPreset,
      effective_preset: state.effectivePreset,
      source: state.source,
      executable: slots.main.executable && slots.utility.executable,
      slots,
      errors,
    };
    assertPublicData(result, "Runtime plan response");
    assertBrowserApiBases(result, "Runtime plan response");
    return result;
  }
}

export function createRuntimeModelMap(options = {}) {
  return new RuntimeModelMap(options);
}

export const modelSlotDefinitions = SLOT_DEFINITIONS;
