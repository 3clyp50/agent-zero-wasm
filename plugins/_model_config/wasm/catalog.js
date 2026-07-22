// Browser-safe model catalog distilled from Agent Zero's model provider YAML.
// This module is data-only: it never reads, stores, or accepts credentials.

const LOCAL_PROVIDER_IDS = new Set(["lm_studio", "llama_cpp", "ollama", "omlx", "vllm"]);
const OAUTH_PROVIDER_IDS = new Set([
  "codex_oauth",
  "github_copilot_oauth",
  "gemini_api_oauth",
  "xai_grok_oauth",
]);

const NON_CHAT_MODEL_TOKENS = Object.freeze([
  "dall-e",
  "gpt-image",
  "image",
  "tts",
  "text-to-speech",
  "whisper",
  "audio",
  "transcribe",
  "transcription",
  "speech",
  "realtime",
  "embedding",
  "embed",
  "moderation",
  "omni-moderation",
  "vision-preview",
]);

const SECRET_OPTION_NAMES = new Set([
  "accesskey",
  "accesstoken",
  "apikey",
  "apitoken",
  "authorization",
  "authtoken",
  "bearer",
  "clientsecret",
  "credential",
  "credentials",
  "idtoken",
  "key",
  "password",
  "refreshtoken",
  "secret",
  "token",
  "xapikey",
]);

const CHAT_SOURCE = Object.freeze([
  ["a0_venice", "Agent Zero API", "openai", "https://llm.agent-zero.ai/v1", { endpointUrl: "https://api.venice.ai/api/v1/models" }],
  ["anthropic", "Anthropic", "anthropic", "", { endpointUrl: "https://api.anthropic.com/v1/models", params: { limit: "1000" } }],
  ["cometapi", "CometAPI", "cometapi", "", { endpointUrl: "https://api.cometapi.com/v1/models" }],
  ["deepseek", "DeepSeek", "deepseek", "", { endpointUrl: "https://api.deepseek.com/models" }],
  ["github_copilot", "GitHub Copilot", "github_copilot"],
  ["google", "Google", "gemini", "", { endpointUrl: "/v1beta/models", format: "google", params: { pageSize: "1000" }, defaultBase: "https://generativelanguage.googleapis.com" }],
  ["groq", "Groq", "groq", "", { endpointUrl: "https://api.groq.com/openai/v1/models" }],
  ["huggingface", "HuggingFace", "huggingface"],
  ["lm_studio", "LM Studio", "lm_studio", "http://host.docker.internal:1234/v1", { endpointUrl: "/v1/models", defaultBase: "http://host.docker.internal:1234" }],
  ["llama_cpp", "llama.cpp", "hosted_vllm", "http://host.docker.internal:8080/v1", { endpointUrl: "/v1/models", defaultBase: "http://host.docker.internal:8080" }],
  ["mistral", "Mistral AI", "mistral", "", { endpointUrl: "https://api.mistral.ai/v1/models" }],
  ["moonshot", "Moonshot AI", "moonshot", "", { endpointUrl: "https://api.moonshot.cn/v1/models" }],
  ["nebius", "Nebius Token Factory", "openai", "https://api.tokenfactory.nebius.com/v1", { endpointUrl: "/models" }],
  ["nvidia_nim", "NVIDIA NIM", "nvidia_nim", "", { endpointUrl: "https://integrate.api.nvidia.com/v1/models" }],
  ["ollama", "Ollama", "ollama", "http://host.docker.internal:11434", { endpointUrl: "/api/tags", format: "ollama", defaultBase: "http://host.docker.internal:11434" }],
  ["omlx", "oMLX", "hosted_vllm", "http://host.docker.internal:8000/v1", { endpointUrl: "/v1/models", defaultBase: "http://host.docker.internal:8000" }],
  ["ollama_cloud", "Ollama Cloud", "openai", "https://ollama.com/v1", { endpointUrl: "/models" }],
  ["openai", "OpenAI", "openai", "", { endpointUrl: "https://api.openai.com/v1/models" }],
  ["azure", "OpenAI Azure", "azure", "", { endpointUrl: "/openai/models", params: { "api-version": "2024-10-21" } }],
  ["bedrock", "AWS Bedrock", "bedrock"],
  ["openrouter", "OpenRouter", "openrouter", "", { endpointUrl: "https://openrouter.ai/api/v1/models" }],
  ["sambanova", "Sambanova", "sambanova", "", { endpointUrl: "https://api.sambanova.ai/v1/models" }],
  ["venice", "Venice.ai", "openai", "https://api.venice.ai/api/v1", { endpointUrl: "https://api.venice.ai/api/v1/models" }],
  ["vllm", "vLLM", "hosted_vllm", "http://host.docker.internal:8000/v1", { endpointUrl: "/v1/models", defaultBase: "http://host.docker.internal:8000" }],
  ["xai", "xAI", "xai", "", { endpointUrl: "https://api.x.ai/v1/models" }],
  ["zai", "Z.AI", "openai", "https://api.z.ai/api/paas/v4", { endpointUrl: "/models" }],
  ["zai_coding", "Z.AI Coding", "openai", "https://api.z.ai/api/coding/paas/v4", { endpointUrl: "/models" }],
  ["other", "Other OpenAI compatible", "openai"],
]);

const EMBEDDING_SOURCE = Object.freeze([
  ["huggingface", "HuggingFace", "huggingface"],
  ["google", "Google", "gemini"],
  ["lm_studio", "LM Studio", "lm_studio", "http://host.docker.internal:1234/v1"],
  ["llama_cpp", "llama.cpp", "hosted_vllm", "http://host.docker.internal:8080/v1"],
  ["mistral", "Mistral AI", "mistral"],
  ["nvidia_nim", "NVIDIA NIM", "nvidia_nim", "", { endpointUrl: "https://integrate.api.nvidia.com/v1/models" }],
  ["ollama", "Ollama", "ollama", "http://host.docker.internal:11434"],
  ["omlx", "oMLX", "hosted_vllm", "http://host.docker.internal:8000/v1"],
  ["openai", "OpenAI", "openai"],
  ["azure", "OpenAI Azure", "azure"],
  ["bedrock", "AWS Bedrock", "bedrock"],
  ["openrouter", "OpenRouter", "openai", "https://openrouter.ai/api/v1"],
  ["a0_venice", "Agent Zero API", "openai", "https://llm.agent-zero.ai/v1", { endpointUrl: "https://api.venice.ai/api/v1/models" }],
  ["venice", "Venice.ai", "openai", "https://api.venice.ai/api/v1", { endpointUrl: "https://api.venice.ai/api/v1/models" }],
  ["vllm", "vLLM", "hosted_vllm", "http://host.docker.internal:8000/v1"],
  ["other", "Other OpenAI compatible", "openai"],
]);

const OAUTH_SOURCE = Object.freeze([
  ["codex_oauth", "Codex/ChatGPT Account", "openai", "http://127.0.0.1/oauth/codex/v1"],
  ["github_copilot_oauth", "GitHub Copilot Account", "openai", "http://127.0.0.1/oauth/github-copilot/v1"],
  ["gemini_api_oauth", "Google Cloud Gemini Account", "openai", "http://127.0.0.1/oauth/gemini-api/v1"],
  ["xai_grok_oauth", "xAI Grok Account", "openai", "http://127.0.0.1/oauth/xai-grok/v1"],
]);

const NO_KEY_CHAT = new Set(["lm_studio", "llama_cpp", "ollama", "omlx", "vllm"]);
const NO_KEY_EMBEDDING = new Set(["huggingface", "lm_studio", "llama_cpp", "ollama", "omlx", "vllm"]);

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function apiKeyMode(kind, id) {
  if (id === "wasm") return "none";
  if (OAUTH_PROVIDER_IDS.has(id)) return "oauth";
  if (id === "other") return "optional";
  if (kind === "embedding" && NO_KEY_EMBEDDING.has(id)) return "none";
  if (kind === "chat" && NO_KEY_CHAT.has(id)) return "none";
  return "required";
}

function availability(id) {
  if (id === "wasm") {
    return { availability: "available", selectable: true, gate: "", availabilityReason: "Runs inside the WebAssembly worker." };
  }
  if (OAUTH_PROVIDER_IDS.has(id)) {
    return {
      availability: "unavailable",
      selectable: false,
      gate: "oauth-backend-unavailable",
      availabilityReason: "Account authentication and its protected proxy are not available in the browser runtime.",
    };
  }
  if (LOCAL_PROVIDER_IDS.has(id)) {
    return {
      availability: "conditional",
      selectable: true,
      gate: "browser-local-endpoint",
      availabilityReason: "Requires a browser-reachable local endpoint; Docker host aliases are only source defaults.",
    };
  }
  return {
    availability: "conditional",
    selectable: true,
    gate: "browser-cors",
    availabilityReason: "Requires the provider endpoint to allow requests from this browser origin.",
  };
}

function browserApiBase(value) {
  return String(value || "").replace("host.docker.internal", "127.0.0.1");
}

function browserModelList(modelList) {
  if (!modelList) return null;
  const sourceDefaultBase = String(modelList.defaultBase || "");
  return {
    ...modelList,
    defaultBase: browserApiBase(sourceDefaultBase),
    sourceDefaultBase,
  };
}

function providerFromSource(kind, [id, name, litellmProvider, defaultApiBase = "", modelList = null]) {
  const category = id === "wasm" ? "offline" : OAUTH_PROVIDER_IDS.has(id) ? "oauth" : LOCAL_PROVIDER_IDS.has(id) ? "local" : "cloud";
  return {
    id,
    value: id,
    name,
    label: name,
    kind,
    category,
    litellmProvider,
    apiKeyMode: apiKeyMode(kind, id),
    defaultApiBase: browserApiBase(defaultApiBase),
    sourceDefaultApiBase: defaultApiBase,
    modelList: browserModelList(modelList),
    ...availability(id),
  };
}

const WASM_CHAT = providerFromSource("chat", ["wasm", "WebAssembly (offline)", "wasm"]);
const WASM_EMBEDDING = {
  ...providerFromSource("embedding", ["wasm", "WebAssembly (offline)", "wasm"]),
  availability: "unavailable",
  selectable: false,
  gate: "wasm-embedding-unavailable",
  availabilityReason: "The current WebAssembly runtime does not implement an embedding model.",
};

export const CHAT_PROVIDERS = deepFreeze([
  WASM_CHAT,
  ...CHAT_SOURCE.map((source) => providerFromSource("chat", source)),
  ...OAUTH_SOURCE.map((source) => providerFromSource("chat", [source[0], source[1], source[2], source[3], { endpointUrl: "/models" }])),
]);

export const EMBEDDING_PROVIDERS = deepFreeze([
  WASM_EMBEDDING,
  ...EMBEDDING_SOURCE.map((source) => providerFromSource("embedding", source)),
]);

export const PROVIDER_CATALOG = deepFreeze({
  chat: CHAT_PROVIDERS,
  embedding: EMBEDDING_PROVIDERS,
});

const STATIC_MODELS = deepFreeze({
  chat: {
    wasm: ["agent-zero-wasm-demo"],
    openrouter: [
      "deepseek/deepseek-v4-flash",
      "google/gemini-3.1-flash-lite",
      "openai/gpt-5.6-luna",
      "openai/gpt-5.6-sol",
      "openai/gpt-5.6-terra",
      "z-ai/glm-5.2",
    ],
  },
  embedding: {
    huggingface: ["sentence-transformers/all-MiniLM-L6-v2"],
  },
});

export const WASM_PRESET = deepFreeze({
  name: "WebAssembly Offline",
  chat: { provider: "wasm", name: "agent-zero-wasm-demo", api_base: "", ctx_length: 200000, ctx_history: 0.7, vision: false, max_embeds: 0, rl_requests: 0, rl_input: 0, rl_output: 0, kwargs: {} },
  utility: { provider: "wasm", name: "agent-zero-wasm-demo", api_base: "", ctx_length: 128000, ctx_input: 0.7, rl_requests: 0, rl_input: 0, rl_output: 0, kwargs: {} },
  embedding: { provider: "", name: "", api_base: "", rl_requests: 0, rl_input: 0, kwargs: {} },
});

export const FALLBACK_PRESETS = deepFreeze([
  {
    name: "Default",
    chat: { provider: "openrouter", name: "openai/gpt-5.6-terra", api_base: "", ctx_length: 200000, ctx_history: 0.7, vision: true, max_embeds: 10, rl_requests: 0, rl_input: 0, rl_output: 0, kwargs: {} },
    utility: { provider: "openrouter", name: "google/gemini-3.1-flash-lite", api_base: "", ctx_length: 128000, ctx_input: 0.7, rl_requests: 0, rl_input: 0, rl_output: 0, kwargs: {} },
    embedding: { provider: "huggingface", name: "sentence-transformers/all-MiniLM-L6-v2", api_base: "", rl_requests: 0, rl_input: 0, kwargs: {} },
  },
  {
    name: "Efficiency",
    chat: { provider: "openrouter", name: "z-ai/glm-5.2", api_base: "", ctx_length: 128000, ctx_history: 0.7, vision: false },
    utility: { provider: "openrouter", name: "deepseek/deepseek-v4-flash" },
  },
  {
    name: "Power",
    chat: { provider: "openrouter", name: "openai/gpt-5.6-sol", api_base: "", ctx_length: 200000, ctx_history: 0.7, vision: true },
    utility: { provider: "openrouter", name: "openai/gpt-5.6-luna" },
  },
]);

export const CATALOG_PRESETS = deepFreeze([
  FALLBACK_PRESETS[0],
  WASM_PRESET,
  ...FALLBACK_PRESETS.slice(1),
]);

function normalizeKind(kind) {
  const value = String(kind || "chat").toLowerCase();
  if (!(value in PROVIDER_CATALOG)) throw new Error(`Unknown model kind: ${kind}`);
  return value;
}

export function getProvider(kind, id) {
  const normalizedKind = normalizeKind(kind);
  const normalizedId = String(id || "").trim().toLowerCase();
  return PROVIDER_CATALOG[normalizedKind].find((provider) => provider.id === normalizedId) || null;
}

export function getProviderOptions(kind, { includeUnavailable = true } = {}) {
  return PROVIDER_CATALOG[normalizeKind(kind)]
    .filter((provider) => includeUnavailable || provider.selectable)
    .map((provider) => ({
      value: provider.id,
      label: provider.name,
      api_key_mode: provider.apiKeyMode,
      availability: provider.availability,
      selectable: provider.selectable,
      gate: provider.gate,
    }));
}

function modelListFor(kind, provider) {
  if (provider.modelList) return provider.modelList;
  if (kind === "embedding") return getProvider("chat", provider.id)?.modelList || null;
  return null;
}

function normalizedSecretName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function validateEndpoint(value) {
  const endpoint = String(value || "").trim();
  if (!endpoint) return "";
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("Model-list API base must be an absolute HTTP or HTTPS URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.host) {
    throw new Error("Model-list API base must be an absolute HTTP or HTTPS URL");
  }
  if (parsed.username || parsed.password) throw new Error("Credentials are not allowed in catalog endpoints");
  for (const name of parsed.searchParams.keys()) {
    if (SECRET_OPTION_NAMES.has(normalizedSecretName(name))) {
      throw new Error("Credentials are not allowed in catalog endpoint query parameters");
    }
  }
  if (parsed.hash) throw new Error("Fragments are not allowed in catalog endpoints");
  return endpoint;
}

function assertRequestOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Model-list options must be an object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "apiBase") throw new Error(`Unsupported catalog option: ${key}`);
  }
}

function credentialDescriptor(provider) {
  if (provider.apiKeyMode === "none") return null;
  if (provider.apiKeyMode === "oauth") return { mode: "backend", name: "oauth" };
  if (provider.id === "google") return { mode: "header", name: "x-goog-api-key" };
  if (provider.id === "anthropic") return { mode: "header", name: "x-api-key" };
  if (provider.id === "azure") return { mode: "header", name: "api-key" };
  return { mode: "header", name: "Authorization", scheme: "Bearer" };
}

function staticHeaders(provider) {
  if (provider.id === "anthropic") return { "anthropic-version": "2023-06-01" };
  if (provider.id === "openrouter") {
    return {
      "HTTP-Referer": "https://agent-zero.ai/",
      "X-Title": "Agent Zero",
      "X-OpenRouter-Categories": "personal-agent,cloud-agent",
    };
  }
  return {};
}

export function resolveModelListRequest(kind, id, options = {}) {
  assertRequestOptions(options);
  const normalizedKind = normalizeKind(kind);
  const provider = getProvider(normalizedKind, id);
  if (!provider || !provider.selectable) return null;
  const userBase = validateEndpoint(options.apiBase || "");
  const metadata = modelListFor(normalizedKind, provider);
  if (!metadata) return null;

  let endpointUrl = metadata.endpointUrl || "/models";
  let format = metadata.format || "openai";
  if (provider.id === "ollama" && userBase.replace(/\/$/, "").endsWith("/v1")) {
    endpointUrl = "/models";
    format = "openai";
  }

  let url;
  if (/^https?:\/\//.test(endpointUrl)) {
    url = validateEndpoint(endpointUrl);
  } else {
    const base = validateEndpoint(userBase || provider.defaultApiBase || metadata.defaultBase || "");
    if (!base) return null;
    const cleanBase = base.replace(/\/$/, "");
    let cleanEndpoint = endpointUrl.startsWith("/") ? endpointUrl : `/${endpointUrl}`;
    if (cleanBase.endsWith("/v1") && cleanEndpoint.startsWith("/v1/")) cleanEndpoint = cleanEndpoint.slice(3);
    url = `${cleanBase}${cleanEndpoint}`;
  }

  const alternateUrls = [];
  if (provider.id === "ollama" && format === "ollama" && url.includes("/api/")) {
    alternateUrls.push(`${url.split("/api/", 1)[0]}/api/ps`);
  }

  return deepFreeze({
    provider: provider.id,
    kind: normalizedKind,
    url,
    method: "GET",
    format,
    params: { ...(metadata.params || {}) },
    headers: staticHeaders(provider),
    credential: credentialDescriptor(provider),
    alternateUrls,
  });
}

function modelName(value, primaryKey = "id") {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return value[primaryKey] || value.id || value.name || "";
}

export function parseModelList(payload, format = "openai") {
  if (Array.isArray(payload)) return payload.map((item) => modelName(item)).filter(Boolean);
  if (!payload || typeof payload !== "object") return [];
  if (format === "ollama") return (payload.models || []).map((item) => modelName(item, "name")).filter(Boolean);
  if (format === "google") {
    return (payload.models || []).map((item) => modelName(item, "name").replace(/^models\//, "")).filter(Boolean);
  }
  const items = "data" in payload ? payload.data : payload.models || [];
  return Array.isArray(items) ? items.map((item) => modelName(item)).filter(Boolean) : [];
}

export function filterModelNames(modelNames, { kind = "chat", query = "" } = {}) {
  const normalizedKind = normalizeKind(kind);
  const needle = String(query || "").trim().toLowerCase();
  const seen = new Set();
  const result = [];
  for (const rawName of modelNames || []) {
    const name = String(rawName || "").trim();
    if (!name || seen.has(name)) continue;
    const lower = name.toLowerCase();
    if (normalizedKind === "chat" && NON_CHAT_MODEL_TOKENS.some((token) => lower.includes(token))) continue;
    if (needle && !lower.includes(needle)) continue;
    seen.add(name);
    result.push(name);
  }
  return result.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
}

export function getStaticModels(kind, id, query = "") {
  const normalizedKind = normalizeKind(kind);
  return filterModelNames(STATIC_MODELS[normalizedKind]?.[String(id || "").toLowerCase()] || [], {
    kind: normalizedKind,
    query,
  });
}

export function mergeModelCatalog(kind, id, remoteModels = [], query = "") {
  return filterModelNames([...getStaticModels(kind, id), ...(remoteModels || [])], { kind, query });
}
