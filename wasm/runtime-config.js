export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  endpoint: "mock://agent-zero",
  model: "agent-zero-wasm-demo",
  maxTurns: 8,
});

export const OPENAI_COMPATIBLE_PROVIDER_BASES = Object.freeze({
  a0_venice: "https://llm.agent-zero.ai/v1",
  cometapi: "https://api.cometapi.com/v1",
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
  llama_cpp: "http://127.0.0.1:8080/v1",
  lm_studio: "http://127.0.0.1:1234/v1",
  mistral: "https://api.mistral.ai/v1",
  moonshot: "https://api.moonshot.cn/v1",
  nebius: "https://api.tokenfactory.nebius.com/v1",
  nvidia_nim: "https://integrate.api.nvidia.com/v1",
  ollama_cloud: "https://ollama.com/v1",
  omlx: "http://127.0.0.1:8000/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  other: "",
  sambanova: "https://api.sambanova.ai/v1",
  venice: "https://api.venice.ai/api/v1",
  vllm: "http://127.0.0.1:8000/v1",
  xai: "https://api.x.ai/v1",
  zai: "https://api.z.ai/api/paas/v4",
  zai_coding: "https://api.z.ai/api/coding/paas/v4",
});

const SECRET_QUERY_NAMES = new Set([
  "accesskey",
  "accesstoken",
  "apikey",
  "apitoken",
  "auth",
  "authentication",
  "authorization",
  "authtoken",
  "bearer",
  "clientsecret",
  "credential",
  "credentials",
  "idtoken",
  "key",
  "password",
  "passwd",
  "refreshtoken",
  "secret",
  "sig",
  "signature",
  "token",
  "xapikey",
]);

export function validateProviderEndpoint(value) {
  const endpoint = String(value || "").trim();
  if (endpoint === DEFAULT_RUNTIME_CONFIG.endpoint) return endpoint;

  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch (_error) {
    throw new Error("Endpoint must be an absolute HTTP or HTTPS URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.host) {
    throw new Error("Endpoint must be an absolute HTTP or HTTPS URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Endpoint credentials are not allowed; use the API key field");
  }
  if (parsed.hash) throw new Error("Endpoint fragments are not allowed");

  for (const name of parsed.searchParams.keys()) {
    const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (SECRET_QUERY_NAMES.has(normalized)) {
      throw new Error(
        "Endpoint query credentials are not allowed; use the API key field",
      );
    }
  }
  return endpoint;
}

export function normalizeRuntimeConfig(value = {}) {
  const endpoint = validateProviderEndpoint(
    value.endpoint || DEFAULT_RUNTIME_CONFIG.endpoint,
  );
  const model = String(value.model || DEFAULT_RUNTIME_CONFIG.model).trim();
  if (!model) throw new Error("Model is required");
  const maxTurns = Number(value.maxTurns ?? DEFAULT_RUNTIME_CONFIG.maxTurns);
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20) {
    throw new Error("maxTurns must be an integer between 1 and 20");
  }
  return { endpoint, model, maxTurns };
}

export function normalizeProviderConfig(value = {}) {
  const publicConfig = normalizeRuntimeConfig(value);
  const apiKey = typeof value.apiKey === "string" ? value.apiKey : "";
  if (
    apiKey &&
    publicConfig.endpoint !== DEFAULT_RUNTIME_CONFIG.endpoint &&
    new URL(publicConfig.endpoint).protocol !== "https:"
  ) {
    throw new Error("API keys require an HTTPS endpoint");
  }
  if (
    apiKey &&
    (publicConfig.endpoint.includes(apiKey) || publicConfig.model.includes(apiKey))
  ) {
    throw new Error("API keys must not be embedded in endpoint or model fields");
  }
  return { ...publicConfig, apiKey };
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPublic(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) throw new Error("Runtime plan must not contain cycles");
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (["apikey", "secret", "token", "password", "authorization", "credential", "credentials"].includes(normalized)) {
      throw new Error("Runtime plan must not contain credentials");
    }
    assertPublic(child, seen);
  }
  seen.delete(value);
}

export function deriveChatCompletionsEndpoint(providerValue, apiBaseValue = "") {
  const provider = String(providerValue || "").trim().toLowerCase();
  if (provider === "wasm") return DEFAULT_RUNTIME_CONFIG.endpoint;
  if (!(provider in OPENAI_COMPATIBLE_PROVIDER_BASES)) {
    throw new Error("Provider transport is not supported by this browser runtime");
  }
  const rawBase = String(apiBaseValue || OPENAI_COMPATIBLE_PROVIDER_BASES[provider] || "").trim();
  if (!rawBase) throw new Error("A browser-reachable OpenAI-compatible API base is required");
  if (rawBase.toLowerCase().includes("host.docker.internal")) {
    throw new Error("Docker host aliases are not browser runtime endpoints");
  }
  const base = validateProviderEndpoint(rawBase);
  const parsed = new URL(base);
  const path = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = /\/chat\/completions$/i.test(path)
    ? path
    : `${path}/chat/completions`.replace(/\/+/g, "/");
  return validateProviderEndpoint(parsed.toString());
}

export function browserProviderCapability(request) {
  if (!plainObject(request) || request.kind !== "chat" || request.slot === "embedding") {
    return { available: false, capability: "unsupported-transport", transport: "", error: "This model transport is unavailable in the browser runtime." };
  }
  const provider = String(request.provider?.value || request.provider?.id || "").trim().toLowerCase();
  if (provider === "wasm") return { available: true, capability: "wasm-offline", transport: "wasm-worker", error: "" };
  try {
    deriveChatCompletionsEndpoint(provider, request.model?.api_base || "");
    return { available: true, capability: "openai-compatible", transport: "provider-worker", error: "" };
  } catch (error) {
    return { available: false, capability: "unsupported-transport", transport: "", error: error instanceof Error ? error.message : "Provider transport is unavailable." };
  }
}

export function runtimeSelectionFromPlan(plan) {
  if (!plainObject(plan)) throw new Error("Runtime plan must be an object");
  assertPublic(plan);
  if (plan.executable !== true) {
    throw new Error("The selected model preset cannot execute in this browser runtime");
  }
  const main = plan.slots?.main;
  if (!plainObject(main) || main.executable !== true) {
    throw new Error("The selected main model cannot execute in this browser runtime");
  }
  const provider = String(main.provider || "").trim().toLowerCase();
  const model = String(main.model || "").trim();
  if (!provider || !model || provider.length > 64 || model.length > 512) {
    throw new Error("Runtime plan has an invalid provider or model");
  }
  const endpoint = deriveChatCompletionsEndpoint(provider, main.api_base || "");
  const publicConfig = normalizeRuntimeConfig({ endpoint, model, maxTurns: DEFAULT_RUNTIME_CONFIG.maxTurns });
  return {
    publicConfig,
    providerConfig: { ...publicConfig, provider },
  };
}
