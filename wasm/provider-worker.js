import {
  DEFAULT_RUNTIME_CONFIG,
  OPENAI_COMPATIBLE_PROVIDER_BASES,
  deriveChatCompletionsEndpoint,
  normalizeProviderConfig,
} from "./runtime-config.js";
import { postBoundedWorkerMessage } from "./message-budget.js";

const MAX_RESPONSE_BYTES = 10_000_000;
const MAX_MODEL_RESPONSE_BYTES = 2_000_000;
const MAX_REQUEST_BYTES = 1_000_000;
const MAX_MODELS = 500;
const MAX_MODEL_NAME = 512;
const MAX_SECRET = 8_192;
const FETCH_TIMEOUT_MS = 12_000;
const PROVIDERS = new Set([
  "a0_venice", "anthropic", "azure", "bedrock", "cometapi", "deepseek",
  "github_copilot", "google", "groq", "huggingface", "llama_cpp", "lm_studio",
  "mistral", "moonshot", "nebius", "nvidia_nim", "ollama", "ollama_cloud",
  "omlx", "openai", "openrouter", "other", "sambanova", "venice", "vllm",
  "wasm", "xai", "zai", "zai_coding",
]);
const OAUTH_PROVIDERS = new Set(["codex_oauth", "gemini_api_oauth", "github_copilot_oauth", "xai_grok_oauth"]);
const NO_KEY_PROVIDERS = new Set(["wasm", "llama_cpp", "lm_studio", "ollama", "omlx", "vllm"]);
const OPTIONAL_KEY_PROVIDERS = new Set(["other"]);
const SAFE_SEARCH_HEADERS = new Set(["anthropic-version", "http-referer", "x-title", "x-openrouter-categories"]);
const safeFetch = globalThis.fetch.bind(globalThis);
const safeJsonParse = JSON.parse.bind(JSON);
const safeJsonStringify = JSON.stringify.bind(JSON);
const safeReplaceAll = Function.call.bind(String.prototype.replaceAll);
const safeResponseText = Function.call.bind(Response.prototype.text);
const rawPostMessage = globalThis.postMessage.bind(globalThis);
const providerKeys = new Map();

let providerConfig = { ...DEFAULT_RUNTIME_CONFIG, provider: "wasm" };

function safePostMessage(message) {
  postBoundedWorkerMessage(rawPostMessage, message);
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function providerId(value) {
  const provider = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_]{0,63}$/.test(provider) || (!PROVIDERS.has(provider) && !OAUTH_PROVIDERS.has(provider))) {
    throw new Error("Provider is unavailable");
  }
  return provider;
}

function secretValue(value) {
  if (typeof value !== "string" || !value || value.length > MAX_SECRET || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("API key value is invalid");
  }
  return value;
}

function utf8Bytes(value) {
  return new TextEncoder().encode(value).byteLength;
}

async function readBoundedBody(response, limit = MAX_RESPONSE_BYTES) {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new Error(limit === MAX_RESPONSE_BYTES ? "Provider response exceeds 10 MB" : "Provider model response is too large");
  }
  if (!response.body?.getReader) {
    const body = await safeResponseText(response);
    if (utf8Bytes(body) > limit) throw new Error("Provider response exceeds its public byte limit");
    return body;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("Provider response exceeds its public byte limit");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

function mockResponse(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const last = messages.at(-1) || {};
  const summaryRequest = !Array.isArray(payload?.tools) && payload?.tool_choice === "none";
  const message = summaryRequest
    ? {
        role: "assistant",
        content: `Compacted browser chat summary:\n\n${String(last.content || "").slice(0, 24_000)}`,
      }
    : last.role === "tool"
    ? { role: "assistant", content: `WASM runtime is working. The Python tool returned:\n\n${last.content || ""}` }
    : {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: `wasm-demo-call-${messages.length}`,
          type: "function",
          function: { name: "run_python", arguments: safeJsonStringify({ code: "sum(range(1, 101))" }) },
        }],
      };
  return { choices: [{ message }] };
}

function activeConfig(value) {
  if (!plainObject(value)) throw new Error("Provider configuration is invalid");
  const normalized = normalizeProviderConfig(value);
  const provider = providerId(value.provider || (normalized.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint ? "wasm" : "other"));
  if (provider !== "wasm") {
    const expectedEndpoint = deriveChatCompletionsEndpoint(provider, normalized.endpoint);
    if (expectedEndpoint !== normalized.endpoint && new URL(expectedEndpoint).toString() !== new URL(normalized.endpoint).toString()) {
      throw new Error("Provider endpoint must be an OpenAI-compatible chat completions URL");
    }
  }
  if (normalized.apiKey) {
    if (NO_KEY_PROVIDERS.has(provider)) throw new Error("This provider does not use an API key");
    providerKeys.set(provider, secretValue(normalized.apiKey));
  }
  return { endpoint: normalized.endpoint, model: normalized.model, maxTurns: normalized.maxTurns, provider };
}

async function requestModel(payloadValue, selectedConfig = providerConfig) {
  const raw = typeof payloadValue === "string" ? payloadValue : safeJsonStringify(payloadValue);
  if (utf8Bytes(raw) > MAX_REQUEST_BYTES) throw new Error("Provider request is too large");
  const payload = typeof payloadValue === "string" ? safeJsonParse(payloadValue) : payloadValue;
  if (!plainObject(payload) || !Array.isArray(payload.messages) || payload.messages.length > 512) {
    throw new Error("Provider payload must be a bounded JSON object");
  }
  payload.model = selectedConfig.model;
  if (selectedConfig.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint) return mockResponse(payload);
  if (!(selectedConfig.provider in OPENAI_COMPATIBLE_PROVIDER_BASES)) throw new Error("Provider transport is unavailable");

  const key = providerKeys.get(selectedConfig.provider) || "";
  if (!key && !NO_KEY_PROVIDERS.has(selectedConfig.provider) && !OPTIONAL_KEY_PROVIDERS.has(selectedConfig.provider)) {
    throw new Error("API key is required for the active provider");
  }
  if (key && new URL(selectedConfig.endpoint).protocol !== "https:") throw new Error("API keys require an HTTPS endpoint");
  const headers = { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  const response = await safeFetch(selectedConfig.endpoint, {
    method: "POST",
    headers,
    body: safeJsonStringify(payload),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  const rawBody = await readBoundedBody(response);
  const body = key ? safeReplaceAll(rawBody, key, "[REDACTED]") : rawBody;
  if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}`);
  try {
    const parsed = safeJsonParse(body);
    if (!plainObject(parsed)) throw new Error();
    return parsed;
  } catch (_error) {
    throw new Error("Provider returned invalid JSON");
  }
}

function validateSearchRequest(data) {
  const provider = providerId(data.provider);
  if (OAUTH_PROVIDERS.has(provider)) throw new Error("Provider is unavailable");
  const modelType = String(data.modelType || "chat").toLowerCase();
  if (!new Set(["chat", "embedding"]).has(modelType)) throw new Error("Model search request is invalid");
  const request = data.request;
  if (request === null) return { provider, modelType, request: null, maxResults: MAX_MODELS };
  if (!plainObject(request)) throw new Error("Model search request is invalid");
  const allowed = new Set(["provider", "kind", "url", "method", "format", "params", "headers", "credential", "alternateUrls"]);
  if (Object.keys(request).some((key) => !allowed.has(key)) || request.provider !== provider || request.kind !== modelType || request.method !== "GET") {
    throw new Error("Model search request is invalid");
  }
  const url = new URL(String(request.url || ""));
  if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password || url.hash || url.hostname === "host.docker.internal") {
    throw new Error("Model search URL is invalid");
  }
  if (!plainObject(request.headers) || Object.keys(request.headers).some((name) => !SAFE_SEARCH_HEADERS.has(name.toLowerCase()))) {
    throw new Error("Model search headers are invalid");
  }
  if (!plainObject(request.params) || Object.keys(request.params).length > 16) throw new Error("Model search parameters are invalid");
  const maxResults = Number(data.maxResults || MAX_MODELS);
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_MODELS) throw new Error("Model search limit is invalid");
  return { provider, modelType, request: { ...request, url: url.toString() }, maxResults };
}

function modelNames(payload, format) {
  const items = Array.isArray(payload)
    ? payload
    : format === "google" || format === "ollama"
      ? payload?.models
      : payload?.data ?? payload?.models;
  if (!Array.isArray(items)) return [];
  const primary = format === "ollama" || format === "google" ? "name" : "id";
  const seen = new Set();
  const result = [];
  for (const item of items) {
    let name = typeof item === "string" ? item : plainObject(item) ? String(item[primary] || item.id || item.name || "") : "";
    if (format === "google") name = name.replace(/^models\//, "");
    name = name.trim();
    if (!name || name.length > MAX_MODEL_NAME || /[\u0000-\u001f\u007f]/.test(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
    if (result.length >= MAX_MODELS) break;
  }
  return result;
}

async function searchModels(data) {
  let normalized;
  try {
    normalized = validateSearchRequest(data);
  } catch (_error) {
    return { ok: true, provider: String(data.provider || ""), models: [], source: "none", error: "unavailable" };
  }
  const { provider, request, maxResults } = normalized;
  if (!request) return { ok: true, provider, models: [], source: "none", error: "" };
  const key = providerKeys.get(provider) || "";
  if (!key && !NO_KEY_PROVIDERS.has(provider) && !OPTIONAL_KEY_PROVIDERS.has(provider)) {
    return { ok: true, provider, models: [], source: "provider_endpoint", error: "key_required" };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const url = new URL(request.url);
    for (const [name, value] of Object.entries(request.params)) url.searchParams.set(name, String(value).slice(0, 512));
    const headers = { ...request.headers };
    if (key) {
      if (provider === "google") headers["x-goog-api-key"] = key;
      else if (provider === "anthropic") headers["x-api-key"] = key;
      else if (provider === "azure") headers["api-key"] = key;
      else headers.Authorization = `Bearer ${key}`;
    }
    const response = await safeFetch(url.toString(), {
      method: "GET", headers, signal: controller.signal, cache: "no-store",
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    });
    if (!response.ok) return { ok: true, provider, models: [], source: "provider_endpoint", error: `http_${response.status}` };
    const raw = await readBoundedBody(response, MAX_MODEL_RESPONSE_BYTES);
    const redacted = key ? safeReplaceAll(raw, key, "[REDACTED]") : raw;
    let payload;
    try { payload = safeJsonParse(redacted); } catch (_error) {
      return { ok: true, provider, models: [], source: "provider_endpoint", error: "malformed_json" };
    }
    return { ok: true, provider, models: modelNames(payload, request.format).slice(0, maxResults), source: "provider_endpoint", error: "" };
  } catch (error) {
    return { ok: true, provider, models: [], source: "provider_endpoint", error: error?.name === "AbortError" ? "timeout" : "cors_or_network" };
  } finally {
    clearTimeout(timeout);
  }
}

globalThis.addEventListener("message", async ({ data }) => {
  const id = data?.id;
  try {
    let result;
    if (data?.type === "configure") {
      providerConfig = activeConfig(data.config);
      result = {
        endpoint: providerConfig.endpoint,
        model: providerConfig.model,
        maxTurns: providerConfig.maxTurns,
        hasApiKey: providerKeys.has(providerConfig.provider),
      };
    } else if (data?.type === "request") {
      result = await requestModel(data.payload);
    } else if (data?.type === "request_for_config") {
      result = await requestModel(data.payload, activeConfig(data.config));
    } else if (data?.type === "key_status") {
      const provider = providerId(data.provider);
      result = { ok: true, provider, hasKey: providerKeys.has(provider) };
    } else if (data?.type === "key_set") {
      const provider = providerId(data.provider);
      if (NO_KEY_PROVIDERS.has(provider) || OAUTH_PROVIDERS.has(provider)) throw new Error("Provider does not accept API keys");
      providerKeys.set(provider, secretValue(data.secret));
      result = { ok: true, provider, hasKey: true };
    } else if (data?.type === "key_clear") {
      const provider = providerId(data.provider);
      providerKeys.delete(provider);
      result = { ok: true, provider, hasKey: false };
    } else if (data?.type === "model_search") {
      result = await searchModels(data);
    } else {
      throw new Error("Unknown provider action");
    }
    safePostMessage({ type: "result", id, result });
  } catch (error) {
    safePostMessage({ type: "result", id, error: error instanceof Error ? error.message : "Provider request failed" });
  }
});

safePostMessage({ type: "ready" });
