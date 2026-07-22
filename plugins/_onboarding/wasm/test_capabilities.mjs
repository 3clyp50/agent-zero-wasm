import assert from "node:assert/strict";
import test from "node:test";

import { getProvider } from "../../_model_config/wasm/catalog.js";
import {
  LOCAL_PROVIDER_IDS,
  MORE_CLOUD_PROVIDER_IDS,
  ONBOARDING_CHOICES,
  ONBOARDING_GROUPS,
  TOP_CLOUD_PROVIDER_IDS,
  getOnboardingChoice,
  projectOnboardingSelection,
} from "./capabilities.js";

test("offline is first and upstream curated order is preserved", () => {
  assert.equal(ONBOARDING_CHOICES[0].id, "wasm");
  assert.equal(ONBOARDING_GROUPS.cloud.length, 22);
  assert.equal(ONBOARDING_GROUPS.local.length, 6);
  assert.equal(ONBOARDING_GROUPS.account.length, 4);
  assert.equal(ONBOARDING_CHOICES.length, 32);
  assert.deepEqual(ONBOARDING_GROUPS.cloud.map(({ id }) => id), [
    ...TOP_CLOUD_PROVIDER_IDS,
    ...MORE_CLOUD_PROVIDER_IDS,
  ]);
  assert.deepEqual(ONBOARDING_GROUPS.local.map(({ id }) => id), [...LOCAL_PROVIDER_IDS]);
  assert.equal(new Set(ONBOARDING_CHOICES.map(({ id }) => id)).size, ONBOARDING_CHOICES.length);
  assert.equal(ONBOARDING_GROUPS.cloud.at(-1).id, "other");
  assert.equal(ONBOARDING_GROUPS.local.at(-1).id, "other");
  assert.equal(getOnboardingChoice("other").group, "cloud");
});

test("every card projects canonical provider metadata", () => {
  for (const choice of ONBOARDING_CHOICES) {
    const provider = getProvider("chat", choice.id);
    assert.ok(provider);
    assert.equal(choice.apiKeyMode, provider.apiKeyMode);
    assert.equal(choice.defaultApiBase, provider.defaultApiBase);
    assert.doesNotMatch(choice.defaultApiBase, /host\.docker\.internal/);
  }
});

test("offline and canonical preset defaults are actionable", () => {
  const wasm = getOnboardingChoice("wasm");
  assert.equal(wasm.apiKeyMode, "none");
  assert.equal(wasm.selectable, true);
  assert.equal(wasm.recommendedPreset, "WebAssembly Offline");
  assert.equal(wasm.defaultChatModel, "agent-zero-wasm-demo");

  const openrouter = getOnboardingChoice("openrouter");
  assert.equal(openrouter.recommendedPreset, "Default");
  assert.equal(openrouter.defaultChatModel, "openai/gpt-5.6-terra");
  assert.equal(openrouter.defaultUtilityModel, "google/gemini-3.1-flash-lite");
  assert.equal(getOnboardingChoice("deepseek").defaultChatModel, "deepseek-chat");
});

test("local/cloud warnings and OAuth gates are honest", () => {
  assert.match(getOnboardingChoice("ollama").warning, /loopback.*CORS/i);
  assert.equal(getOnboardingChoice("ollama").defaultApiBase, "http://127.0.0.1:11434");
  assert.match(getOnboardingChoice("openai").warning, /CORS/i);
  for (const choice of ONBOARDING_GROUPS.account) {
    assert.equal(choice.selectable, false);
    assert.equal(choice.gate, "oauth-backend-unavailable");
    assert.ok(choice.oauthRequirements.length >= 6);
  }
});

test("selection accepts only bounded public fields", () => {
  assert.deepEqual(projectOnboardingSelection({ providerId: "wasm" }), {
    providerId: "wasm",
    apiKeyMode: "none",
    defaultApiBase: "",
    presetName: "WebAssembly Offline",
    defaultChatModel: "agent-zero-wasm-demo",
    defaultUtilityModel: "agent-zero-wasm-demo",
  });
  assert.throws(() => projectOnboardingSelection({ providerId: "codex_oauth" }), /unavailable/i);
  assert.throws(() => projectOnboardingSelection({ providerId: "../openai" }), /invalid/i);
  assert.throws(() => projectOnboardingSelection({ providerId: "openai", apiKey: "never-echo" }), /Secret/i);
  assert.throws(() => projectOnboardingSelection({ providerId: "wasm", presetName: "Default" }), /preset/i);
});
