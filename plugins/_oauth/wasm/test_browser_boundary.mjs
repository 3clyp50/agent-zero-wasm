import assert from "node:assert/strict";
import test from "node:test";

import {
  OAUTH_BROWSER_CAPABILITIES,
  OAUTH_BROWSER_REQUIREMENTS,
  describeOAuthBrowserBoundary,
  getOAuthBrowserCapability,
} from "./browser-boundary.js";

test("canonical account providers remain explicitly unavailable", () => {
  assert.deepEqual(
    OAUTH_BROWSER_CAPABILITIES.map(({ providerId }) => providerId),
    ["codex_oauth", "github_copilot_oauth", "gemini_api_oauth", "xai_grok_oauth"],
  );
  for (const capability of OAUTH_BROWSER_CAPABILITIES) {
    assert.equal(capability.available, false);
    assert.equal(capability.selectable, false);
    assert.equal(capability.reasonCode, "browser-oauth-unavailable");
  }
});

test("boundary names the minimum protected infrastructure", () => {
  const text = OAUTH_BROWSER_REQUIREMENTS.join(" ");
  assert.match(text, /public client/i);
  assert.match(text, /PKCE S256/);
  assert.match(text, /state validation/i);
  assert.match(text, /redirect URI/i);
  assert.match(text, /token Worker/i);
  assert.match(text, /CORS/i);
});

test("upstream flows are audit hints, never working-flow claims", () => {
  assert.match(getOAuthBrowserCapability("codex_oauth").upstreamFlow, /device_code/);
  assert.equal(getOAuthBrowserCapability("github_copilot_oauth").upstreamFlow, "device_code");
  assert.match(getOAuthBrowserCapability("gemini_api_oauth").upstreamFlow, /browser_pkce/);
  assert.match(getOAuthBrowserCapability("xai_grok_oauth").upstreamFlow, /manual_callback/);
});

test("public requests are bounded and secret-shaped inputs fail closed", () => {
  assert.equal(describeOAuthBrowserBoundary({ providerId: "codex_oauth" }).selectable, false);
  assert.throws(() => getOAuthBrowserCapability("../codex"), /invalid/i);
  assert.throws(() => getOAuthBrowserCapability("x".repeat(65)), /invalid/i);
  assert.throws(() => getOAuthBrowserCapability("missing_oauth"), /not in the browser catalog/i);
  for (const field of ["token", "codeVerifier", "client_secret", "state", "callbackUrl"]) {
    assert.throws(
      () => describeOAuthBrowserBoundary({ providerId: "codex_oauth", [field]: "never-echo" }),
      /not accepted/i,
    );
  }
  assert.doesNotMatch(JSON.stringify(OAUTH_BROWSER_CAPABILITIES), /host\.docker\.internal/);
});
