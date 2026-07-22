import { CATALOG_PRESETS, getProvider } from "../../_model_config/wasm/catalog.js";
import { OAUTH_BROWSER_CAPABILITIES } from "../../_oauth/wasm/browser-boundary.js";

export const TOP_CLOUD_PROVIDER_IDS = Object.freeze([
  "openrouter", "a0_venice", "openai", "anthropic", "google", "deepseek",
  "venice", "zai", "mistral", "nvidia_nim", "azure",
]);
export const MORE_CLOUD_PROVIDER_IDS = Object.freeze([
  "ollama_cloud", "bedrock", "groq", "xai", "moonshot", "nebius",
  "huggingface", "github_copilot", "sambanova", "cometapi", "other",
]);
export const LOCAL_PROVIDER_IDS = Object.freeze([
  "ollama", "lm_studio", "omlx", "llama_cpp", "vllm", "other",
]);

const SECRET_LIKE_FIELD = /(?:token|secret|password|credential|authorization|api.?key|code|verifier|state|callback)/i;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_]{0,63}$/;
const DEEPSEEK_DEFAULTS = Object.freeze({ chat: "deepseek-chat", utility: "deepseek-chat" });

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function presetMappings(providerId) {
  return CATALOG_PRESETS.flatMap((preset) => {
    const roles = ["chat", "utility", "embedding"].filter(
      (role) => preset[role]?.provider === providerId,
    );
    if (!roles.length) return [];
    return [{
      name: preset.name,
      roles,
      models: Object.fromEntries(roles.map((role) => [role, preset[role].name || ""])),
    }];
  });
}

function warningFor(group) {
  if (group === "offline") return "Runs in this tab without an API key.";
  if (group === "local") return "Requires a browser-reachable loopback endpoint with CORS enabled; Docker aliases are not browser addresses.";
  if (group === "account") return "Requires protected backend OAuth infrastructure and is unavailable in this browser runtime.";
  return "The provider endpoint must allow requests from this browser origin (CORS).";
}

function choice(providerId, group, tier = group) {
  const provider = getProvider("chat", providerId);
  if (!provider) throw new Error(`Missing canonical chat provider: ${providerId}`);
  const mappings = presetMappings(providerId);
  const chatMapping = mappings.find(({ roles }) => roles.includes("chat"));
  const utilityMapping = mappings.find(({ roles }) => roles.includes("utility"));
  const defaults = providerId === "deepseek" ? DEEPSEEK_DEFAULTS : null;
  const oauth = OAUTH_BROWSER_CAPABILITIES.find(({ providerId: id }) => id === providerId);
  return {
    id: provider.id,
    name: provider.name,
    group,
    tier,
    apiKeyMode: provider.apiKeyMode,
    defaultApiBase: provider.defaultApiBase,
    availability: provider.availability,
    selectable: provider.selectable,
    gate: provider.gate,
    availabilityReason: provider.availabilityReason,
    warning: warningFor(group),
    presetMappings: mappings,
    recommendedPreset: chatMapping?.name || "",
    defaultChatModel: defaults?.chat || chatMapping?.models.chat || "",
    defaultUtilityModel: defaults?.utility || utilityMapping?.models.utility || "",
    oauthRequirements: oauth?.requirements || [],
  };
}

const OFFLINE = [choice("wasm", "offline")];
const CLOUD = [
  ...TOP_CLOUD_PROVIDER_IDS.map((id) => choice(id, "cloud", "top")),
  ...MORE_CLOUD_PROVIDER_IDS.map((id) => choice(id, "cloud", "more")),
];
const LOCAL = LOCAL_PROVIDER_IDS.map((id) => choice(id, "local"));
const ACCOUNT = OAUTH_BROWSER_CAPABILITIES.map(({ providerId }) => choice(providerId, "account"));

export const ONBOARDING_GROUPS = deepFreeze({
  offline: OFFLINE,
  cloud: CLOUD,
  local: LOCAL,
  account: ACCOUNT,
});

// Upstream intentionally presents `other` in both More Cloud and Local. The
// flat list is unique and keeps its first (Cloud) occurrence.
export const ONBOARDING_CHOICES = deepFreeze(
  [...OFFLINE, ...CLOUD, ...LOCAL, ...ACCOUNT].filter(
    (item, index, all) => all.findIndex(({ id }) => id === item.id) === index,
  ),
);

const CHOICE_BY_ID = new Map(ONBOARDING_CHOICES.map((item) => [item.id, item]));

export function getOnboardingChoice(providerId) {
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    throw new Error("Onboarding provider identifier is invalid.");
  }
  return CHOICE_BY_ID.get(providerId) || null;
}

// Returns only public configuration hints. Credentials stay in Provider Worker memory.
export function projectOnboardingSelection(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Onboarding selection is invalid.");
  }
  for (const key of Object.keys(input)) {
    if (SECRET_LIKE_FIELD.test(key)) throw new Error("Secret material is not accepted by onboarding.");
    if (key !== "providerId" && key !== "presetName") throw new Error("Onboarding selection is invalid.");
  }
  const selected = getOnboardingChoice(input.providerId);
  if (!selected) throw new Error("Onboarding provider is unknown.");
  if (!selected.selectable) throw new Error("Onboarding provider is unavailable in this runtime.");
  if (input.presetName !== undefined && (
    typeof input.presetName !== "string"
    || input.presetName.length > 80
    || !selected.presetMappings.some(({ name }) => name === input.presetName)
  )) {
    throw new Error("Onboarding preset is invalid for this provider.");
  }
  return deepFreeze({
    providerId: selected.id,
    apiKeyMode: selected.apiKeyMode,
    defaultApiBase: selected.defaultApiBase,
    presetName: input.presetName || selected.recommendedPreset,
    defaultChatModel: selected.defaultChatModel,
    defaultUtilityModel: selected.defaultUtilityModel,
  });
}
