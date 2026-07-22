export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  endpoint: "mock://agent-zero",
  model: "agent-zero-wasm-demo",
  maxTurns: 8,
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
