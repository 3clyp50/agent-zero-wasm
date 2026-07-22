import {
  getProvider,
  getStaticModels,
  mergeModelCatalog,
  resolveModelListRequest,
} from "./catalog.js";

export const API_KEY_MASK = "************";

export const PROVIDER_CALL_TYPES = Object.freeze({
  KEY_STATUS: "key_status",
  KEY_SET: "key_set",
  KEY_CLEAR: "key_clear",
  MODEL_SEARCH: "model_search",
});

export const PROVIDER_CONTRACT_LIMITS = Object.freeze({
  providerId: 64,
  secret: 8_192,
  query: 200,
  apiBase: 2_048,
  modelName: 512,
  models: 500,
  source: 64,
  workerError: 2_048,
  timeoutMin: 10,
  timeoutMax: 60_000,
  timeoutDefault: 12_000,
});

const MODEL_SOURCES = new Set([
  "none",
  "static",
  "catalog",
  "fallback",
  "provider",
  "provider_endpoint",
  "worker",
]);

const PUBLIC_MESSAGES = Object.freeze({
  "invalid-callback": "Provider transport is unavailable.",
  "invalid-options": "Provider request options are invalid.",
  "invalid-provider": "Provider identifier is invalid.",
  "unknown-provider": "Provider is not in the catalog.",
  "provider-unavailable": "Provider is unavailable in this runtime.",
  "api-key-not-supported": "This provider does not use an API key.",
  "api-key-required": "An API key is required for this provider.",
  "invalid-secret": "API key value is invalid.",
  "reveal-unsupported": "API keys cannot be revealed from the Provider Worker.",
  timeout: "Provider Worker request timed out.",
  "worker-failure": "Provider Worker request failed.",
  "malformed-response": "Provider Worker returned an invalid response.",
  "model-search-failed": "Provider model search failed.",
});

export class ProviderContractError extends Error {
  constructor(code) {
    super(PUBLIC_MESSAGES[code] || PUBLIC_MESSAGES["worker-failure"]);
    this.name = "ProviderContractError";
    this.code = code in PUBLIC_MESSAGES ? code : "worker-failure";
  }
}

function fail(code) {
  throw new ProviderContractError(code);
}

function normalizeTimeout(value) {
  const timeoutMs = Number(value ?? PROVIDER_CONTRACT_LIMITS.timeoutDefault);
  if (
    !Number.isInteger(timeoutMs)
    || timeoutMs < PROVIDER_CONTRACT_LIMITS.timeoutMin
    || timeoutMs > PROVIDER_CONTRACT_LIMITS.timeoutMax
  ) {
    fail("invalid-options");
  }
  return timeoutMs;
}

function normalizeProviderId(value) {
  if (typeof value !== "string") fail("invalid-provider");
  const provider = value.trim().toLowerCase();
  if (
    !provider
    || provider.length > PROVIDER_CONTRACT_LIMITS.providerId
    || !/^[a-z0-9][a-z0-9_]*$/.test(provider)
  ) {
    fail("invalid-provider");
  }
  return provider;
}

function keyProvider(value) {
  const provider = normalizeProviderId(value);
  const metadata = getProvider("chat", provider) || getProvider("embedding", provider);
  if (!metadata) fail("unknown-provider");
  return metadata;
}

function modelProvider(kindValue, providerValue) {
  const kind = String(kindValue || "chat").trim().toLowerCase();
  if (!["chat", "embedding"].includes(kind)) fail("invalid-options");
  const provider = normalizeProviderId(providerValue);
  const metadata = getProvider(kind, provider);
  if (!metadata) fail("unknown-provider");
  if (!metadata.selectable) fail("provider-unavailable");
  return { kind, metadata };
}

function assertKeyLifecycle(metadata) {
  if (!metadata.selectable || metadata.apiKeyMode === "oauth") fail("provider-unavailable");
  if (metadata.apiKeyMode === "none") fail("api-key-not-supported");
}

function validateSecret(value) {
  if (
    typeof value !== "string"
    || !value
    || value.length > PROVIDER_CONTRACT_LIMITS.secret
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    fail("invalid-secret");
  }
  return value;
}

function validateText(value, limit, allowEmpty = true) {
  if (typeof value !== "string" || value.length > limit || (!allowEmpty && !value)) {
    fail("invalid-options");
  }
  return value;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(value, allowedKeys) {
  if (!isPlainObject(value)) fail("malformed-response");
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) fail("malformed-response");
  }
}

function validateStatusResponse(value, provider, expectedHasKey = null) {
  assertExactKeys(value, new Set(["ok", "provider", "hasKey"]));
  if (
    value.ok !== true
    || value.provider !== provider
    || typeof value.hasKey !== "boolean"
    || (expectedHasKey !== null && value.hasKey !== expectedHasKey)
  ) {
    fail("malformed-response");
  }
  return value.hasKey;
}

function publicStatus(metadata, hasKey) {
  return Object.freeze({
    provider: metadata.id,
    apiKeyMode: metadata.apiKeyMode,
    hasKey,
    masked: hasKey ? API_KEY_MASK : "",
  });
}

function publicWorkerFailure(error) {
  if (error instanceof ProviderContractError) return error;
  return new ProviderContractError("worker-failure");
}

export function createProviderContract(callProvider, options = {}) {
  if (typeof callProvider !== "function") fail("invalid-callback");
  if (!isPlainObject(options)) fail("invalid-options");
  for (const key of Object.keys(options)) {
    if (key !== "timeoutMs") fail("invalid-options");
  }
  const timeoutMs = normalizeTimeout(options.timeoutMs);

  async function invoke(type, payload) {
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new ProviderContractError("timeout")),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => callProvider(type, payload)),
        timeout,
      ]);
    } catch (error) {
      throw publicWorkerFailure(error);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function getKeyStatus(providerValue) {
    const metadata = keyProvider(providerValue);
    if (!metadata.selectable || metadata.apiKeyMode === "oauth") {
      fail("provider-unavailable");
    }
    const response = await invoke(PROVIDER_CALL_TYPES.KEY_STATUS, {
      provider: metadata.id,
    });
    const hasKey = validateStatusResponse(response, metadata.id);
    if (metadata.apiKeyMode === "none" && hasKey) fail("malformed-response");
    return publicStatus(metadata, hasKey);
  }

  async function setKey(providerValue, secretValue) {
    const metadata = keyProvider(providerValue);
    assertKeyLifecycle(metadata);
    const secret = validateSecret(secretValue);
    const payload = { provider: metadata.id, secret };
    try {
      const response = await invoke(PROVIDER_CALL_TYPES.KEY_SET, payload);
      const hasKey = validateStatusResponse(response, metadata.id, true);
      return publicStatus(metadata, hasKey);
    } finally {
      payload.secret = "";
    }
  }

  async function clearKey(providerValue) {
    const metadata = keyProvider(providerValue);
    assertKeyLifecycle(metadata);
    const response = await invoke(PROVIDER_CALL_TYPES.KEY_CLEAR, {
      provider: metadata.id,
    });
    const hasKey = validateStatusResponse(response, metadata.id, false);
    return publicStatus(metadata, hasKey);
  }

  async function revealKey(providerValue) {
    const metadata = keyProvider(providerValue);
    assertKeyLifecycle(metadata);
    fail("reveal-unsupported");
  }

  async function searchModels(searchOptions = {}) {
    if (!isPlainObject(searchOptions)) fail("invalid-options");
    const allowed = new Set(["provider", "modelType", "query", "apiBase"]);
    for (const key of Object.keys(searchOptions)) {
      if (!allowed.has(key)) fail("invalid-options");
    }
    const { kind, metadata } = modelProvider(
      searchOptions.modelType || "chat",
      searchOptions.provider,
    );
    const query = validateText(searchOptions.query || "", PROVIDER_CONTRACT_LIMITS.query);
    const apiBase = validateText(searchOptions.apiBase || "", PROVIDER_CONTRACT_LIMITS.apiBase);

    if (metadata.apiKeyMode === "oauth") fail("provider-unavailable");
    if (metadata.apiKeyMode === "required") {
      const status = await getKeyStatus(metadata.id);
      if (!status.hasKey) fail("api-key-required");
    }

    let request;
    try {
      request = resolveModelListRequest(kind, metadata.id, { apiBase });
    } catch (_error) {
      fail("invalid-options");
    }
    const response = await invoke(PROVIDER_CALL_TYPES.MODEL_SEARCH, {
      provider: metadata.id,
      modelType: kind,
      query,
      apiBase,
      request,
      maxResults: PROVIDER_CONTRACT_LIMITS.models,
    });
    assertExactKeys(response, new Set(["ok", "provider", "models", "source", "error"]));
    if (response.ok !== true) fail("model-search-failed");
    if (
      response.provider !== metadata.id
      || !Array.isArray(response.models)
      || response.models.length > PROVIDER_CONTRACT_LIMITS.models
      || (response.source !== undefined && typeof response.source !== "string")
      || String(response.source || "").length > PROVIDER_CONTRACT_LIMITS.source
      || (response.error !== undefined && typeof response.error !== "string")
      || String(response.error || "").length > PROVIDER_CONTRACT_LIMITS.workerError
    ) {
      fail("malformed-response");
    }
    for (const model of response.models) {
      if (
        typeof model !== "string"
        || !model.trim()
        || model.length > PROVIDER_CONTRACT_LIMITS.modelName
        || /[\u0000-\u001f\u007f]/.test(model)
      ) {
        fail("malformed-response");
      }
    }

    const source = String(
      response.source
      || (getStaticModels(kind, metadata.id).length ? "static" : "provider"),
    );
    if (!MODEL_SOURCES.has(source)) fail("malformed-response");
    const models = mergeModelCatalog(kind, metadata.id, response.models, query)
      .slice(0, PROVIDER_CONTRACT_LIMITS.models);
    return Object.freeze({
      provider: metadata.id,
      modelType: kind,
      models,
      source,
      warning: Boolean(response.error),
    });
  }

  return Object.freeze({
    getKeyStatus,
    setKey,
    clearKey,
    revealKey,
    searchModels,
  });
}
