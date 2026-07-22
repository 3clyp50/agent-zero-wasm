import { CHAT_PROVIDERS } from "../../_model_config/wasm/catalog.js";

const PROVIDER_FLOW_HINTS = Object.freeze({
  codex_oauth: "device_code_and_backend_browser_pkce",
  github_copilot_oauth: "device_code",
  gemini_api_oauth: "backend_browser_pkce_with_manual_callback",
  xai_grok_oauth: "backend_browser_pkce_with_manual_callback",
});

const SECRET_LIKE_FIELD = /(?:token|secret|password|credential|authorization|api.?key|code|verifier|state|callback)/i;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_]{0,63}$/;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

export const OAUTH_BROWSER_REQUIREMENTS = deepFreeze([
  "Provider-approved browser public client",
  "PKCE S256 challenge and verifier binding",
  "Cryptographically random state validation",
  "Exact redirect URI binding",
  "Protected token Worker or same-origin backend proxy",
  "Provider CORS approval or a narrowly scoped proxy",
  "Protected refresh-token rotation and revocation",
]);

export const OAUTH_BROWSER_CAPABILITIES = deepFreeze(
  CHAT_PROVIDERS
    .filter(({ category }) => category === "oauth")
    .map((provider) => ({
      providerId: provider.id,
      name: provider.name,
      upstreamFlow: PROVIDER_FLOW_HINTS[provider.id] || "backend_only",
      available: false,
      selectable: false,
      reasonCode: "browser-oauth-unavailable",
      reason: "Account authentication and its protected token proxy are not implemented in this browser runtime.",
      requirements: OAUTH_BROWSER_REQUIREMENTS,
    })),
);

const CAPABILITY_BY_ID = new Map(
  OAUTH_BROWSER_CAPABILITIES.map((capability) => [capability.providerId, capability]),
);

export class OAuthBrowserBoundaryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OAuthBrowserBoundaryError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new OAuthBrowserBoundaryError(code, message);
}

export function getOAuthBrowserCapability(providerId) {
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    fail("invalid-provider", "OAuth provider identifier is invalid.");
  }
  const capability = CAPABILITY_BY_ID.get(providerId);
  if (!capability) fail("unknown-provider", "OAuth provider is not in the browser catalog.");
  return capability;
}

// This is a public status projection only. It deliberately accepts no login,
// callback, device-code, token, verifier, state, or credential material.
export function describeOAuthBrowserBoundary(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("invalid-request", "OAuth capability request is invalid.");
  }
  for (const key of Object.keys(input)) {
    if (SECRET_LIKE_FIELD.test(key)) {
      fail("secret-input-rejected", "Secret or authorization material is not accepted by the browser boundary.");
    }
    if (key !== "providerId") fail("invalid-request", "OAuth capability request is invalid.");
  }
  return getOAuthBrowserCapability(input.providerId);
}
