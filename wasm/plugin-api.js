export const FIXED_BROWSER_PLUGIN_IDS = Object.freeze([
  "_model_config",
  "_onboarding",
  "_oauth",
  "_skills",
  "_commands",
  "_memory",
  "_goal",
  "_chat_compaction",
  "_whisper_stt",
]);

const FIXED_ID_SET = new Set(FIXED_BROWSER_PLUGIN_IDS);
const SAFE_ID = /^_[a-z0-9_]{1,63}$/;
const SAFE_ENTRY = /^(?:webui|wasm|extensions\/webui)\/[A-Za-z0-9_./-]+$/;
const ACTIONS = new Set([
  "get_config",
  "get_default_config",
  "save_config",
  "list_configs",
  "get_toggle_status",
  "toggle_plugin",
  "get_doc",
]);
const PLUGIN_KEYS = [
  "id", "title", "description", "version", "capability", "gate",
  "available", "availability_reason", "always_enabled", "settings_sections",
  "per_project_config", "per_agent_config", "entrypoints", "extensions",
  "actions", "default_config", "readme",
];
const ACTION_KEYS = Object.freeze({
  get_config: ["action", "plugin_name", "project_name", "agent_profile"],
  get_default_config: ["action", "plugin_name"],
  save_config: ["action", "plugin_name", "project_name", "agent_profile", "settings"],
  list_configs: ["action", "plugin_name", "asset_type"],
  get_toggle_status: ["action", "plugin_name", "project_name", "agent_profile"],
  toggle_plugin: ["action", "plugin_name", "project_name", "agent_profile", "enabled", "clear_overrides"],
  get_doc: ["action", "plugin_name", "doc"],
});
const encoder = new TextEncoder();
export const BROWSER_PLUGIN_CONFIG_STORAGE_KEY = "a0-wasm-plugin-config-v1";
const BROWSER_PLUGIN_CONFIG_STORAGE_VERSION = 2;
const MAX_PLUGIN_CONFIG_STORAGE_BYTES = 16_384;
const MAX_HIDDEN_SKILLS = 14;
const SAFE_SKILL_PATH = /^wasm\/(?:skills|imported)\/[a-z0-9][a-z0-9-]{0,63}$/;

export class BrowserPluginApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "BrowserPluginApiError";
    this.status = status;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BrowserPluginApiError(label + " must be an object");
  }
  return value;
}

function exactKeys(value, allowed, label) {
  object(value, label);
  const allowlist = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowlist.has(key)) {
      throw new BrowserPluginApiError(label + " contains unsupported field: " + key);
    }
  }
}

function exactShape(value, allowed, label) {
  exactKeys(value, allowed, label);
  if (Object.keys(value).length !== allowed.length) {
    throw new BrowserPluginApiError(label + " is missing a required field");
  }
}

function text(value, label, maximum = 500) {
  if (typeof value !== "string") {
    throw new BrowserPluginApiError(label + " must be text");
  }
  const result = value.trim();
  if (encoder.encode(result).byteLength > maximum) {
    throw new BrowserPluginApiError(label + " is too large", 413);
  }
  return result;
}

function assertPublicJson(value, depth = 0) {
  if (depth > 8) throw new BrowserPluginApiError("Plugin configuration is too deep", 413);
  if (value == null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new BrowserPluginApiError("Plugin configuration contains an invalid number");
    return;
  }
  if (typeof value === "string") {
    if (encoder.encode(value).byteLength > 16_384) {
      throw new BrowserPluginApiError("Plugin configuration value is too large", 413);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 256) throw new BrowserPluginApiError("Plugin configuration array is too large", 413);
    for (const item of value) assertPublicJson(item, depth + 1);
    return;
  }
  object(value, "Plugin configuration");
  for (const [key, item] of Object.entries(value)) {
    if (["__proto__", "constructor", "prototype"].includes(key)) {
      throw new BrowserPluginApiError("Plugin configuration key is invalid");
    }
    if (/(?:api.?key|authorization|credential|password|secret|token)/i.test(key)) {
      throw new BrowserPluginApiError("Credentials are not accepted by the public plugin API");
    }
    assertPublicJson(item, depth + 1);
  }
}

function validateEntrypoint(value) {
  if (value === "") return value;
  if (typeof value !== "string" || !SAFE_ENTRY.test(value) || value.includes("..")) {
    throw new BrowserPluginApiError("Plugin entrypoint is invalid");
  }
  return value;
}

export function validatePluginRegistry(value) {
  exactKeys(value, ["schema_version", "runtime", "plugins"], "Plugin registry");
  if (value.schema_version !== 1 || value.runtime !== "browser-wasm") {
    throw new BrowserPluginApiError("Unsupported plugin registry");
  }
  if (!Array.isArray(value.plugins) || value.plugins.length !== FIXED_BROWSER_PLUGIN_IDS.length) {
    throw new BrowserPluginApiError("Plugin registry must match the fixed browser port allowlist");
  }

  const seen = new Set();
  const plugins = value.plugins.map((raw) => {
    exactKeys(raw, PLUGIN_KEYS, "Plugin metadata");
    const plugin = clone(raw);
    if (!SAFE_ID.test(plugin.id) || !FIXED_ID_SET.has(plugin.id) || seen.has(plugin.id)) {
      throw new BrowserPluginApiError("Plugin identifier is not in the fixed browser allowlist");
    }
    seen.add(plugin.id);
    for (const field of ["title", "description", "version", "capability", "gate", "availability_reason", "readme"]) {
      plugin[field] = text(plugin[field], field, field === "readme" ? 16_384 : 1_000);
    }
    if (typeof plugin.available !== "boolean" || typeof plugin.always_enabled !== "boolean") {
      throw new BrowserPluginApiError("Plugin availability flags must be boolean");
    }
    if (plugin.always_enabled && !plugin.available) {
      throw new BrowserPluginApiError("An unavailable plugin cannot be always enabled");
    }
    if (!Array.isArray(plugin.settings_sections) || plugin.settings_sections.length > 8) {
      throw new BrowserPluginApiError("Plugin settings sections are invalid");
    }
    if (plugin.per_project_config || plugin.per_agent_config) {
      throw new BrowserPluginApiError("Host-scoped plugin configuration is unavailable in WebAssembly");
    }
    exactKeys(plugin.entrypoints, ["main", "config", "thumbnail"], "Plugin entrypoints");
    for (const key of ["main", "config", "thumbnail"]) {
      plugin.entrypoints[key] = validateEntrypoint(plugin.entrypoints[key]);
    }
    if (!Array.isArray(plugin.extensions) || plugin.extensions.length > 16) {
      throw new BrowserPluginApiError("Plugin extensions are invalid");
    }
    plugin.extensions = plugin.extensions.map(validateEntrypoint);
    if (!Array.isArray(plugin.actions) || !plugin.actions.length) {
      throw new BrowserPluginApiError("Plugin action allowlist is required");
    }
    plugin.actions = plugin.actions.map((action) => {
      if (!ACTIONS.has(action)) throw new BrowserPluginApiError("Plugin action is not browser safe");
      return action;
    });
    if (new Set(plugin.actions).size !== plugin.actions.length) {
      throw new BrowserPluginApiError("Plugin actions must be unique");
    }
    object(plugin.default_config, "Plugin default configuration");
    assertPublicJson(plugin.default_config);
    if (encoder.encode(JSON.stringify(plugin.default_config)).byteLength > 32_768) {
      throw new BrowserPluginApiError("Plugin default configuration is too large", 413);
    }
    return plugin;
  });

  if (seen.size !== FIXED_ID_SET.size || FIXED_BROWSER_PLUGIN_IDS.some((id) => !seen.has(id))) {
    throw new BrowserPluginApiError("Plugin registry fixed ports do not match");
  }
  return { schema_version: 1, runtime: "browser-wasm", plugins };
}

function listItem(plugin) {
  const entry = (name) => plugin.entrypoints[name];
  return {
    name: plugin.id,
    display_name: plugin.title,
    title: plugin.title,
    description: plugin.description,
    version: plugin.version,
    path: "plugins/" + plugin.id,
    is_custom: false,
    builtin: true,
    always_enabled: plugin.always_enabled,
    toggle_state: plugin.available ? "enabled" : "disabled",
    has_main_screen: Boolean(entry("main")),
    has_config_screen: Boolean(entry("config")),
    has_execute_script: false,
    has_readme: Boolean(plugin.readme),
    has_license: false,
    thumbnail_url: entry("thumbnail")
      ? "/plugins/" + plugin.id + "/" + entry("thumbnail")
      : "",
    settings_sections: [...plugin.settings_sections],
    per_project_config: false,
    per_agent_config: false,
    browser_availability: plugin.available ? "available" : "unavailable",
    browser_availability_reason: plugin.availability_reason,
    capability: plugin.capability,
    gate: plugin.gate,
  };
}

function checkScope(input) {
  for (const key of ["project_name", "agent_profile"]) {
    if (input[key] == null || input[key] === "") continue;
    text(input[key], key, 128);
    throw new BrowserPluginApiError("Project and agent-profile plugin scopes are unavailable in WebAssembly", 409);
  }
}

function response(body, status = 200) {
  return { status, body };
}

function normalizeHiddenSkills(value) {
  if (!Array.isArray(value) || value.length > MAX_HIDDEN_SKILLS) {
    throw new BrowserPluginApiError("hidden_skills must be a bounded array");
  }
  const result = [];
  const seen = new Set();
  for (const raw of value) {
    exactKeys(raw, ["name", "path"], "hidden skill");
    const entry = {};
    if (Object.hasOwn(raw, "name")) {
      if (
        typeof raw.name !== "string"
        || raw.name.trim() !== raw.name
        || raw.name.length < 1
        || raw.name.length > 100
        || encoder.encode(raw.name).byteLength > 400
        || /[\x00-\x1f\x7f]/.test(raw.name)
      ) {
        throw new BrowserPluginApiError("hidden skill name is invalid");
      }
      entry.name = raw.name;
    }
    if (Object.hasOwn(raw, "path")) {
      if (typeof raw.path !== "string" || !SAFE_SKILL_PATH.test(raw.path)) {
        throw new BrowserPluginApiError("hidden skill path is invalid");
      }
      entry.path = raw.path;
    }
    if (!entry.name && !entry.path) {
      throw new BrowserPluginApiError("hidden skill needs a name or browser path");
    }
    const key = String(entry.path || entry.name).toLowerCase();
    if (seen.has(key)) {
      throw new BrowserPluginApiError("hidden_skills contains a duplicate entry");
    }
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function validatePluginConfig(plugin, value) {
  object(value, "settings");
  assertPublicJson(value);
  if (encoder.encode(JSON.stringify(value)).byteLength > 32_768) {
    throw new BrowserPluginApiError("Plugin configuration is too large", 413);
  }
  const allowed = Object.keys(plugin.default_config);
  exactShape(value, allowed, "settings");
  if (plugin.id === "_skills") {
    return { hidden_skills: normalizeHiddenSkills(value.hidden_skills) };
  }
  if (plugin.id === "_whisper_stt") {
    const language = typeof value.language === "string" ? value.language.trim() : "";
    if (
      !language
      || encoder.encode(language).byteLength > 64
      || (language !== "auto" && !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(language))
      || typeof value.continuous !== "boolean"
      || typeof value.interim_results !== "boolean"
      || !["draft", "send"].includes(value.message_mode)
    ) throw new BrowserPluginApiError("Speech recognition settings are invalid");
    return {
      language,
      continuous: value.continuous,
      interim_results: value.interim_results,
      message_mode: value.message_mode,
    };
  }
  return clone(value);
}

function defaultPersistedConfigs(byId) {
  const skills = byId.get("_skills");
  const speech = byId.get("_whisper_stt");
  return {
    _skills: validatePluginConfig(skills, skills.default_config),
    _whisper_stt: validatePluginConfig(speech, speech.default_config),
  };
}

function readPersistedConfigs(storage, defaults) {
  if (!storage) return clone(defaults);
  try {
    const raw = storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY);
    if (raw == null) return clone(defaults);
    if (
      typeof raw !== "string"
      || encoder.encode(raw).byteLength > MAX_PLUGIN_CONFIG_STORAGE_BYTES
    ) {
      throw new BrowserPluginApiError("Stored plugin configuration is invalid");
    }
    const envelope = JSON.parse(raw);
    exactShape(envelope, ["version", "configs"], "Stored plugin configuration");
    if (![1, BROWSER_PLUGIN_CONFIG_STORAGE_VERSION].includes(envelope.version)) {
      throw new BrowserPluginApiError("Stored plugin configuration version is unsupported");
    }
    exactShape(
      envelope.configs,
      envelope.version === 1 ? ["_skills"] : ["_skills", "_whisper_stt"],
      "Stored plugin configurations",
    );
    const restored = {
      _skills: validatePluginConfig(
        { id: "_skills", default_config: defaults._skills },
        envelope.configs._skills,
      ),
      _whisper_stt: envelope.version === 1
        ? clone(defaults._whisper_stt)
        : validatePluginConfig(
            { id: "_whisper_stt", default_config: defaults._whisper_stt },
            envelope.configs._whisper_stt,
          ),
    };
    if (envelope.version === 1) {
      storage.setItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY, JSON.stringify({
        version: BROWSER_PLUGIN_CONFIG_STORAGE_VERSION,
        configs: restored,
      }));
    }
    return restored;
  } catch (_error) {
    try {
      storage.removeItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY);
    } catch (_removeError) {
      // Storage denial is still a fail-closed default configuration.
    }
    return clone(defaults);
  }
}

function writePersistedConfigs(storage, configs) {
  if (!storage) {
    throw new BrowserPluginApiError("Browser storage is unavailable", 503);
  }
  const serialized = JSON.stringify({
    version: BROWSER_PLUGIN_CONFIG_STORAGE_VERSION,
    configs,
  });
  if (encoder.encode(serialized).byteLength > MAX_PLUGIN_CONFIG_STORAGE_BYTES) {
    throw new BrowserPluginApiError("Plugin configuration is too large", 413);
  }
  try {
    storage.setItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY, serialized);
  } catch (_error) {
    throw new BrowserPluginApiError("Browser plugin settings could not be persisted", 503);
  }
}

export function createBrowserPluginApi(registryValue, { storage = null } = {}) {
  const registry = validatePluginRegistry(registryValue);
  const byId = new Map(registry.plugins.map((plugin) => [plugin.id, plugin]));
  if (
    storage != null
    && (
      typeof storage.getItem !== "function"
      || typeof storage.setItem !== "function"
      || typeof storage.removeItem !== "function"
    )
  ) {
    throw new BrowserPluginApiError("Browser plugin storage is invalid");
  }
  const defaultConfigs = defaultPersistedConfigs(byId);
  let persistedConfigs = readPersistedConfigs(storage, defaultConfigs);

  function pluginsList(input) {
    exactKeys(input, ["filter"], "plugins_list request");
    const filter = input.filter == null ? {} : input.filter;
    exactKeys(filter, ["builtin", "custom", "search"], "plugins_list filter");
    if (filter.builtin != null && typeof filter.builtin !== "boolean") {
      throw new BrowserPluginApiError("builtin filter must be boolean");
    }
    if (filter.custom != null && typeof filter.custom !== "boolean") {
      throw new BrowserPluginApiError("custom filter must be boolean");
    }
    const includeBuiltin = filter.builtin !== false;
    const includeCustom = filter.custom === true;
    const query = filter.search == null ? "" : text(filter.search, "search", 256).toLowerCase();
    if (!includeBuiltin || includeCustom && !includeBuiltin) return response({ plugins: [] });
    const plugins = registry.plugins
      .filter((plugin) => !query || [plugin.id, plugin.title, plugin.description]
        .some((value) => value.toLowerCase().includes(query)))
      .map(listItem);
    return response({ plugins });
  }

  function pluginAction(input) {
    object(input, "plugins request");
    const action = typeof input.action === "string" ? input.action : "";
    const allowedKeys = ACTION_KEYS[action];
    if (!allowedKeys) throw new BrowserPluginApiError("Unsupported browser plugin action", 404);
    exactKeys(input, allowedKeys, "plugins request");
    const pluginId = text(input.plugin_name, "plugin_name", 128);
    const plugin = byId.get(pluginId);
    if (!plugin) throw new BrowserPluginApiError("Plugin is not in the fixed browser allowlist", 404);
    if (!plugin.actions.includes(action)) {
      throw new BrowserPluginApiError("Action is unavailable for this browser plugin", 409);
    }
    checkScope(input);

    if (action === "get_doc") {
      if (input.doc !== "readme") throw new BrowserPluginApiError("Only the public README is available", 404);
      return response({ filename: plugin.id + "/README.md", content: plugin.readme });
    }
    if (action === "get_toggle_status") {
      return response({
        ok: true,
        status: plugin.available ? "enabled" : "disabled",
        loaded_path: "",
        loaded_project_name: "",
        loaded_agent_profile: "",
      });
    }
    if (action === "toggle_plugin") {
      if (typeof input.enabled !== "boolean") {
        throw new BrowserPluginApiError("enabled must be boolean");
      }
      const fixedEnabled = plugin.available && plugin.always_enabled;
      if (input.enabled !== fixedEnabled) {
        throw new BrowserPluginApiError(
          plugin.available
            ? "This core browser port is always enabled"
            : plugin.availability_reason,
          409,
        );
      }
      return response({ ok: true, status: fixedEnabled ? "enabled" : "disabled" });
    }
    if (action === "list_configs") {
      if (input.asset_type != null && !["config", "toggle"].includes(input.asset_type)) {
        throw new BrowserPluginApiError("asset_type is invalid");
      }
      return response({ ok: true, data: [] });
    }
    if (action === "get_config" || action === "get_default_config") {
      const config = action === "get_config" && Object.hasOwn(persistedConfigs, plugin.id)
        ? persistedConfigs[plugin.id]
        : plugin.default_config;
      return response({
        ok: true,
        data: clone(config),
        loaded_path: "",
        loaded_project_name: "",
        loaded_agent_profile: "",
      });
    }
    if (action === "save_config") {
      const settings = validatePluginConfig(plugin, input.settings);
      if (Object.hasOwn(persistedConfigs, plugin.id)) {
        const next = { ...persistedConfigs, [plugin.id]: settings };
        writePersistedConfigs(storage, next);
        persistedConfigs = next;
      }
      return response({ ok: true, data: clone(settings) });
    }
    throw new BrowserPluginApiError("Unsupported browser plugin action", 404);
  }

  return Object.freeze({
    registry: clone(registry),
    dispatch(endpoint, input) {
      try {
        const path = String(endpoint || "").replace(/^\/+/, "").replace(/^api\//, "").replace(/\/$/, "");
        const body = input == null ? {} : input;
        if (path === "plugins_list") return pluginsList(body);
        if (path === "plugins") return pluginAction(body);
        throw new BrowserPluginApiError("Unsupported browser plugin endpoint", 404);
      } catch (error) {
        const status = error instanceof BrowserPluginApiError ? error.status : 400;
        return response({ ok: false, error: error instanceof Error ? error.message : "Plugin request failed" }, status);
      }
    },
  });
}
