import {
  CHAT_PROVIDERS,
  EMBEDDING_PROVIDERS,
  getProvider,
  getStaticModels,
} from "./catalog.js";
import { PresetStore } from "./presets.js";
import {
  API_KEY_MASK,
  ProviderContractError,
  createProviderContract,
} from "./provider-contract.js";
import { RuntimeModelMap } from "./runtime-map.js";

const ENDPOINTS = new Set([
  "model_config_get",
  "model_presets",
  "model_search",
  "api_keys",
  "model_override",
  "model_config_set",
]);

const LIMITS = Object.freeze({ bytes: 128 * 1024, depth: 12, nodes: 4096, string: 16_384 });
const MANUAL_MODEL_ENTRY_MESSAGE = "This provider does not expose a model list. Enter its model name manually.";
const BROWSER_ENDPOINT_FAILURE_MESSAGE = "The provider endpoint could not be reached from this browser. Check the API base URL, that the endpoint is running, and its CORS policy; static catalog results may still be shown.";

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertBoundedInput(value) {
  if (!plainObject(value)) throw new ApiError(400, "Request body must be an object.");
  const seen = new WeakSet();
  const budget = { nodes: 0 };
  const visit = (item, depth) => {
    if (depth > LIMITS.depth) throw new ApiError(400, "Request body is invalid.");
    if (typeof item === "string" && item.length > LIMITS.string) throw new ApiError(413, "Request body is too large.");
    if (!item || typeof item !== "object") return;
    if (seen.has(item)) throw new ApiError(400, "Request body is invalid.");
    if (!Array.isArray(item) && !plainObject(item)) throw new ApiError(400, "Request body is invalid.");
    seen.add(item);
    budget.nodes += 1;
    if (budget.nodes > LIMITS.nodes) throw new ApiError(413, "Request body is too large.");
    for (const child of Object.values(item)) visit(child, depth + 1);
    seen.delete(item);
  };
  visit(value, 0);
  let json;
  try {
    json = JSON.stringify(value);
  } catch (_error) {
    throw new ApiError(400, "Request body is invalid.");
  }
  if (new TextEncoder().encode(json).byteLength > LIMITS.bytes) {
    throw new ApiError(413, "Request body is too large.");
  }
}

function assertKeys(value, allowed) {
  if (!plainObject(value)) throw new ApiError(400, "Request body is invalid.");
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ApiError(400, "Request body contains unsupported fields.");
  }
}

function endpointName(path) {
  const raw = String(path || "").trim();
  const prefixes = ["/api/plugins/_model_config/", "/plugins/_model_config/", "plugins/_model_config/"];
  const name = prefixes.find((prefix) => raw.startsWith(prefix));
  return name ? raw.slice(name.length) : raw;
}

function scopeFrom(input) {
  const explicit = String(input.scope || "").trim();
  if (explicit) return explicit;
  const project = String(input.project_name || "").trim();
  const profile = String(input.agent_profile || "").trim();
  if (project && profile) return `project:${project}|profile:${profile}`;
  if (project) return `project:${project}`;
  if (profile) return `profile:${profile}`;
  return "global";
}

function runtimeInput(input) {
  return {
    scope: scopeFrom(input),
    ...(input.context_id ? { context_id: input.context_id } : {}),
  };
}

function publicFailure(error) {
  if (error instanceof ApiError) return { status: error.status, body: { ok: false, error: error.message } };
  if (error instanceof ProviderContractError) {
    const invalid = ["invalid-options", "invalid-provider", "unknown-provider", "invalid-secret", "api-key-not-supported"];
    return { status: invalid.includes(error.code) ? 400 : 503, body: { ok: false, error: error.message } };
  }
  if (error instanceof RangeError) return { status: 404, body: { ok: false, error: "Requested model preset was not found." } };
  if (error instanceof TypeError) return { status: 400, body: { ok: false, error: "Invalid model configuration request." } };
  return { status: 500, body: { ok: false, error: "Model configuration request failed." } };
}

function providerRows() {
  const seen = new Set();
  const rows = [];
  for (const provider of [...CHAT_PROVIDERS, ...EMBEDDING_PROVIDERS]) {
    if (seen.has(provider.id) || !provider.selectable || provider.apiKeyMode === "oauth") continue;
    seen.add(provider.id);
    rows.push(provider);
  }
  return rows;
}

function validateRenames(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) throw new ApiError(400, "Preset renames are invalid.");
  return value.map((item) => {
    if (!plainObject(item) || Object.keys(item).some((key) => !["from", "to"].includes(key))) {
      throw new ApiError(400, "Preset renames are invalid.");
    }
    const from = String(item.from || "").trim();
    const to = String(item.to || "").trim();
    if (!from || !to || from === "Default") throw new ApiError(400, "Preset renames are invalid.");
    return { from, to };
  });
}

function repairOverrideReferences(runtimeMap, replacements) {
  for (const [contextId, override] of runtimeMap.overrides) {
    const current = String(override?.preset_name || "").trim();
    const replacement = replacements.get(current.toLocaleLowerCase("en-US"));
    if (replacement) runtimeMap.overrides.set(contextId, { preset_name: replacement });
  }
}

function reconcilePresets(store, target, renames) {
  for (const rename of renames) {
    if (store.get(rename.from)) store.rename(rename.from, rename.to);
  }
  const targetNames = new Set(target.map((preset) => preset.name.toLocaleLowerCase("en-US")));
  for (const preset of target) {
    const existing = store.get(preset.name);
    const slots = { chat: preset.chat, utility: preset.utility, embedding: preset.embedding };
    if (existing) store.update(existing.name, slots);
    else store.add(preset);
  }
  const removed = [];
  for (const preset of store.list()) {
    if (preset.name !== "Default" && !targetNames.has(preset.name.toLocaleLowerCase("en-US"))) {
      store.delete(preset.name);
      removed.push(preset.name);
    }
  }
  return removed;
}

export function createModelConfigApi({
  storage = null,
  callProvider,
  providerCapability = null,
  applyRuntimePlan = null,
  providerTimeoutMs,
} = {}) {
  if (applyRuntimePlan !== null && typeof applyRuntimePlan !== "function") {
    throw new TypeError("applyRuntimePlan must be a function");
  }
  const presetStore = new PresetStore({ storage });
  const providerContract = createProviderContract(callProvider, {
    ...(providerTimeoutMs === undefined ? {} : { timeoutMs: providerTimeoutMs }),
  });
  const runtimeMap = new RuntimeModelMap({ presetStore, providerCapability });

  function snapshotPublicState() {
    return {
      presets: presetStore.exportEnvelope(),
      overrides: [...runtimeMap.overrides].map(([key, value]) => [key, structuredClone(value)]),
    };
  }

  function restorePublicState(snapshot) {
    presetStore.restoreEnvelope(snapshot.presets);
    runtimeMap.overrides.clear();
    for (const [key, value] of snapshot.overrides) runtimeMap.overrides.set(key, value);
  }

  async function withAppliedMutation(input, operation) {
    const snapshot = snapshotPublicState();
    try {
      const result = await operation();
      await applyPlan(input);
      return result;
    } catch (error) {
      restorePublicState(snapshot);
      throw error;
    }
  }

  async function keyStatusSnapshot() {
    const keys = {};
    const status = {};
    await Promise.all(providerRows().map(async (provider) => {
      let current = { hasKey: false, masked: "" };
      try {
        current = await providerContract.getKeyStatus(provider.id);
      } catch (_error) {
        // Failed checks are fail-closed and indistinguishable from no key.
      }
      status[provider.id] = Boolean(current.hasKey);
      keys[provider.id] = {
        label: provider.name,
        has_key: Boolean(current.hasKey),
        masked: current.hasKey ? API_KEY_MASK : "",
      };
    }));
    return { keys, status };
  }

  async function applyPlan(input = {}) {
    if (!applyRuntimePlan) return;
    const plan = runtimeMap.executionPlan(runtimeInput(input));
    try {
      await applyRuntimePlan(structuredClone(plan));
    } catch (_error) {
      throw new ApiError(503, "Runtime configuration could not be applied.");
    }
  }

  async function modelConfigGet(input) {
    const mapped = runtimeMap.modelConfigGet(runtimeInput(input));
    const plan = runtimeMap.executionPlan(runtimeInput(input));
    const main = mapped.config.chat_model;
    const provider = getProvider("chat", main.provider);
    const snapshot = await keyStatusSnapshot();
    const keyReady = provider?.apiKeyMode !== "required" || snapshot.status[provider.id] === true;
    mapped.api_key_status = snapshot.status;
    mapped.model_configured = Boolean(main.provider && main.name && plan.slots.main.executable && keyReady);
    return mapped;
  }

  async function modelPresets(input) {
    const action = String(input.action || "get");
    const scope = scopeFrom(input);
    if (action === "get") {
      const presets = presetStore.list();
      const state = runtimeMap.switcherView(runtimeInput(input));
      return {
        ok: true,
        presets,
        global_presets: presets,
        project_presets: [],
        configured_preset: state.configuredPreset,
        selected_preset: state.effectivePreset,
      };
    }
    if (action === "resolve") {
      const requested = presetStore.get(input.name);
      if (!requested) throw new RangeError("Preset does not exist");
      return { ok: true, preset: { ...presetStore.resolve(requested.name), scope: "global", project_name: "" } };
    }
    if (action === "select") {
      return withAppliedMutation(input, () => {
        const preset = presetStore.get(input.name);
        if (!preset) throw new RangeError("Preset does not exist");
        if (input.context_id) runtimeMap.modelOverride({ context_id: input.context_id, action: "set_preset", preset_name: preset.name, scope });
        else presetStore.select(preset.name, scope);
        return { ok: true, selected_preset: preset.name };
      });
    }
    if (action === "save") {
      return withAppliedMutation(input, () => {
        if (!Array.isArray(input.presets)) throw new ApiError(400, "Presets must be an array.");
        const renames = validateRenames(input.renames);
        const validated = new PresetStore({ storage: null, sourcePresets: input.presets }).list();
        const simulation = new PresetStore({ storage: null, sourcePresets: presetStore.list() });
        reconcilePresets(simulation, validated, renames);
        const previous = presetStore.list().map((preset) => preset.name);
        reconcilePresets(presetStore, validated, renames);
        const replacements = new Map(renames.map(({ from, to }) => [from.toLocaleLowerCase("en-US"), to]));
        const current = new Set(presetStore.list().map((preset) => preset.name.toLocaleLowerCase("en-US")));
        for (const name of previous) {
          const key = name.toLocaleLowerCase("en-US");
          if (!current.has(key) && !replacements.has(key)) replacements.set(key, "Default");
        }
        repairOverrideReferences(runtimeMap, replacements);
        return { ok: true, presets: presetStore.list() };
      });
    }
    if (action === "reset") {
      return withAppliedMutation(input, () => {
        const previous = presetStore.list().map((preset) => preset.name);
        const presets = presetStore.reset();
        const current = new Set(presets.map((preset) => preset.name.toLocaleLowerCase("en-US")));
        repairOverrideReferences(runtimeMap, new Map(previous
          .filter((name) => !current.has(name.toLocaleLowerCase("en-US")))
          .map((name) => [name.toLocaleLowerCase("en-US"), "Default"])));
        return { ok: true, presets };
      });
    }
    throw new ApiError(400, "Unknown preset action.");
  }

  async function modelSearch(input) {
    const provider = String(input.provider || "").trim().toLowerCase();
    const modelType = String(input.model_type || "chat").trim().toLowerCase();
    const query = String(input.query || "").trim();
    if (!provider) return { models: [], provider: "", source: "none", error: "" };
    if (provider === "other") {
      return { models: [], provider, source: "manual", error: MANUAL_MODEL_ENTRY_MESSAGE };
    }
    if (String(input.api_base || "").toLowerCase().includes("host.docker.internal")) {
      throw new ApiError(400, "API base must be reachable from the browser.");
    }
    try {
      const result = await providerContract.searchModels({
        provider,
        modelType,
        query,
        apiBase: String(input.api_base || "").trim(),
      });
      return {
        models: [...result.models],
        provider: result.provider,
        source: result.source,
        error: result.warning ? BROWSER_ENDPOINT_FAILURE_MESSAGE : "",
      };
    } catch (error) {
      if (error instanceof ProviderContractError && ["invalid-options", "invalid-provider", "unknown-provider"].includes(error.code)) throw error;
      const models = getStaticModels(modelType, provider, query);
      return {
        models,
        provider,
        source: models.length ? "static" : "none",
        error: error instanceof ProviderContractError && ["api-key-required", "provider-unavailable"].includes(error.code)
          ? error.message
          : BROWSER_ENDPOINT_FAILURE_MESSAGE,
      };
    }
  }

  async function apiKeys(input) {
    const action = String(input.action || "get");
    if (action === "get") {
      return { keys: (await keyStatusSnapshot()).keys };
    }
    if (action === "reveal") {
      throw new ApiError(403, "API keys cannot be revealed.");
    }
    if (action === "set") {
      if (!plainObject(input.keys) || Object.keys(input.keys).length > 64) throw new ApiError(400, "Invalid keys format.");
      const transient = { ...input.keys };
      try {
        for (const [provider, rawValue] of Object.entries(transient)) {
          if (typeof rawValue !== "string") throw new ApiError(400, "Invalid keys format.");
          if (rawValue === API_KEY_MASK) await providerContract.getKeyStatus(provider);
          else if (!rawValue) await providerContract.clearKey(provider);
          else await providerContract.setKey(provider, rawValue);
        }
      } finally {
        for (const provider of Object.keys(transient)) transient[provider] = "";
      }
      return { ok: true };
    }
    throw new ApiError(400, "Unknown API key action.");
  }

  const handlers = {
    model_config_get: modelConfigGet,
    model_presets: modelPresets,
    model_search: modelSearch,
    api_keys: apiKeys,
    async model_override(input) {
      if (String(input.action || "get") === "get") return runtimeMap.modelOverride({ ...input, scope: scopeFrom(input) });
      return withAppliedMutation(input, () => runtimeMap.modelOverride({ ...input, scope: scopeFrom(input) }));
    },
    async model_config_set(input) {
      return withAppliedMutation(input, () => runtimeMap.modelConfigSet(input, { scope: scopeFrom(input) }));
    },
  };

  async function dispatch(path, input = {}) {
    const endpoint = endpointName(path);
    if (!ENDPOINTS.has(endpoint)) return { status: 404, body: { ok: false, error: "Model configuration endpoint not found." } };
    try {
      assertBoundedInput(input);
      const body = await handlers[endpoint](input);
      return { status: 200, body };
    } catch (error) {
      return publicFailure(error);
    }
  }

  return Object.freeze({ dispatch, presetStore, runtimeMap });
}

export const MODEL_CONFIG_API_ENDPOINTS = Object.freeze([...ENDPOINTS]);
