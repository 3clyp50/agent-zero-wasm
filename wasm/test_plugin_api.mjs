import assert from "node:assert/strict";
import test from "node:test";

import registry from "./plugin-registry.json" with { type: "json" };
import {
  BROWSER_PLUGIN_CONFIG_STORAGE_KEY,
  FIXED_BROWSER_PLUGIN_IDS,
  createBrowserPluginApi,
  validatePluginRegistry,
} from "./plugin-api.js";
import { BROWSER_EXTENSION_MANIFEST } from "./worker-output.js";

const api = createBrowserPluginApi(registry);

class MemoryStorage {
  constructor() {
    this.values = new Map();
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

test("public registry is exact, fixed, and credential-free", () => {
  const validated = validatePluginRegistry(registry);
  assert.deepEqual(validated.plugins.map(({ id }) => id), FIXED_BROWSER_PLUGIN_IDS);
  assert.equal(JSON.stringify(validated).includes("must-not-cross"), false);
  assert.equal(validated.plugins.find(({ id }) => id === "_oauth").available, false);
  assert.match(
    validated.plugins.find(({ id }) => id === "_oauth").availability_reason,
    /not implemented/,
  );
  assert.throws(
    () => validatePluginRegistry({ ...registry, token: "must-not-cross" }),
    /unsupported field: token/,
  );
});

test("fixed registry extensions and the trusted loader manifest agree exactly", () => {
  const expected = registry.plugins.flatMap((plugin) => (
    plugin.extensions.map((extension) => `plugins/${plugin.id}/${extension}`)
  ));
  const order = new Map(expected.map((path, index) => [path, index]));
  const actual = Object.values(BROWSER_EXTENSION_MANIFEST)
    .flat()
    .filter((path) => path.startsWith("plugins/"));
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
  );
  for (const [extensionPoint, paths] of Object.entries(BROWSER_EXTENSION_MANIFEST)) {
    const pluginPaths = paths.filter((path) => path.startsWith("plugins/"));
    assert.deepEqual(
      pluginPaths,
      [...pluginPaths].sort((left, right) => order.get(left) - order.get(right)),
      extensionPoint,
    );
  }
});

test("plugins_list implements builtin, custom, and bounded search semantics", () => {
  const builtin = api.dispatch("plugins_list", {
    filter: { builtin: true, custom: false, search: "" },
  });
  assert.equal(builtin.status, 200);
  assert.deepEqual(builtin.body.plugins.map(({ name }) => name), FIXED_BROWSER_PLUGIN_IDS);
  assert.equal(builtin.body.plugins.every(({ is_custom }) => is_custom === false), true);
  assert.equal(builtin.body.plugins.every(({ builtin }) => builtin === true), true);

  assert.deepEqual(
    api.dispatch("plugins_list", {
      filter: { builtin: false, custom: true, search: "" },
    }).body.plugins,
    [],
  );
  assert.deepEqual(
    api.dispatch("plugins_list", {
      filter: { builtin: true, custom: false, search: "lexical" },
    }).body.plugins.map(({ name }) => name),
    ["_memory"],
  );
  assert.equal(
    api.dispatch("plugins_list", {
      filter: { builtin: true, custom: false, search: "x".repeat(300) },
    }).status,
    413,
  );
});

test("list metadata maps only real browser entrypoints and exposes OAuth gate", () => {
  const plugins = api.dispatch("plugins_list", {}).body.plugins;
  const model = plugins.find(({ name }) => name === "_model_config");
  const skills = plugins.find(({ name }) => name === "_skills");
  const oauth = plugins.find(({ name }) => name === "_oauth");
  assert.equal(model.has_main_screen, true);
  assert.equal(model.has_config_screen, true);
  assert.equal(skills.has_main_screen, false);
  assert.equal(skills.has_config_screen, true);
  assert.equal(oauth.has_main_screen, true);
  assert.equal(oauth.has_config_screen, false);
  assert.equal(oauth.toggle_state, "disabled");
  assert.equal(oauth.browser_availability, "unavailable");
  assert.match(oauth.description, /Unavailable in WebAssembly/);
  assert.equal(plugins.every(({ has_execute_script }) => has_execute_script === false), true);
  assert.equal(plugins.every(({ per_project_config }) => per_project_config === false), true);
});

test("generic config and document actions are per-plugin allowlisted", () => {
  const config = api.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_skills",
    project_name: "",
    agent_profile: "",
  });
  assert.deepEqual(config.body, {
    ok: true,
    data: { hidden_skills: [] },
    loaded_path: "",
    loaded_project_name: "",
    loaded_agent_profile: "",
  });
  assert.deepEqual(
    api.dispatch("plugins", {
      action: "list_configs",
      plugin_name: "_memory",
      asset_type: "config",
    }).body,
    { ok: true, data: [] },
  );
  const readme = api.dispatch("plugins", {
    action: "get_doc",
    plugin_name: "_commands",
    doc: "readme",
  });
  assert.equal(readme.status, 200);
  assert.match(readme.body.content, /does not execute Python hooks/);

  assert.equal(api.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_oauth",
  }).status, 409);
  assert.equal(api.dispatch("plugins", {
    action: "get_doc",
    plugin_name: "_oauth",
    doc: "license",
  }).status, 404);
});

test("skills and speech config persist through one versioned public store", () => {
  const storage = new MemoryStorage();
  const first = createBrowserPluginApi(registry, { storage });
  const settings = {
    hidden_skills: [
      { name: "Persistent Workspace Files", path: "wasm/skills/workspace-files" },
      { path: "wasm/imported/imported-browser-checklist" },
    ],
  };
  const saved = first.dispatch("plugins", {
    action: "save_config",
    plugin_name: "_skills",
    project_name: "",
    agent_profile: "",
    settings,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.data, settings);
  assert.deepEqual(first.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_skills",
  }).body.data, settings);
  const speech = {
    language: "it-IT",
    continuous: true,
    interim_results: false,
    message_mode: "send",
  };
  assert.equal(first.dispatch("plugins", {
    action: "save_config",
    plugin_name: "_whisper_stt",
    project_name: "",
    agent_profile: "",
    settings: speech,
  }).status, 200);

  const envelope = JSON.parse(storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY));
  assert.deepEqual(Object.keys(envelope).sort(), ["configs", "version"]);
  assert.equal(envelope.version, 2);
  assert.deepEqual(Object.keys(envelope.configs), ["_skills", "_whisper_stt"]);
  assert.deepEqual(envelope.configs._skills, settings);
  assert.deepEqual(envelope.configs._whisper_stt, speech);

  const restored = createBrowserPluginApi(registry, { storage });
  assert.deepEqual(restored.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_skills",
  }).body.data, settings);
  assert.deepEqual(restored.dispatch("plugins", {
    action: "get_default_config",
    plugin_name: "_skills",
  }).body.data, { hidden_skills: [] });
  assert.deepEqual(restored.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_whisper_stt",
  }).body.data, speech);
});

test("version-one skills storage migrates in place with speech defaults", () => {
  const storage = new MemoryStorage();
  storage.setItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY, JSON.stringify({
    version: 1,
    configs: { _skills: { hidden_skills: [] } },
  }));
  const restored = createBrowserPluginApi(registry, { storage });
  assert.deepEqual(restored.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_whisper_stt",
  }).body.data, {
    language: "en-US",
    continuous: false,
    interim_results: true,
    message_mode: "draft",
  });
  const migrated = JSON.parse(storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY));
  assert.equal(migrated.version, 2);
  assert.deepEqual(Object.keys(migrated.configs), ["_skills", "_whisper_stt"]);
});

test("corrupt, future, secret-shaped, and extra persisted state fails closed", () => {
  const invalidStates = [
    "{",
    JSON.stringify({ version: 3, configs: { _skills: { hidden_skills: [] } } }),
    JSON.stringify({
      version: 1,
      configs: { _skills: { hidden_skills: [] } },
      extra: true,
    }),
    JSON.stringify({
      version: 1,
      configs: { _skills: { hidden_skills: [], api_key: "must-not-cross" } },
    }),
  ];
  for (const raw of invalidStates) {
    const storage = new MemoryStorage();
    storage.setItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY, raw);
    const restored = createBrowserPluginApi(registry, { storage });
    assert.deepEqual(restored.dispatch("plugins", {
      action: "get_config",
      plugin_name: "_skills",
    }).body.data, { hidden_skills: [] });
    assert.equal(storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY), null);
  }
});

test("speech config rejects secret fields, malformed languages, extras, and invalid modes", () => {
  const storage = new MemoryStorage();
  const secured = createBrowserPluginApi(registry, { storage });
  const base = {
    language: "en-US",
    continuous: false,
    interim_results: true,
    message_mode: "draft",
  };
  for (const settings of [
    { ...base, api_key: "must-not-cross" },
    { ...base, extra: true },
    { ...base, language: "../../host" },
    { ...base, message_mode: "command" },
    { ...base, continuous: "true" },
  ]) {
    assert.equal(secured.dispatch("plugins", {
      action: "save_config",
      plugin_name: "_whisper_stt",
      project_name: "",
      agent_profile: "",
      settings,
    }).status, 400);
  }
  assert.equal(storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY), null);
});

test("skills save rejects secrets, extra keys, host paths, and oversized lists", () => {
  const storage = new MemoryStorage();
  const secured = createBrowserPluginApi(registry, { storage });
  const invalidSettings = [
    { hidden_skills: [], api_key: "must-not-cross" },
    { hidden_skills: [], extra: true },
    { hidden_skills: [{ name: "Workspace", path: "/home/user/skill" }] },
    { hidden_skills: [{ name: "Workspace", path: "wasm/skills/workspace-files", extra: true }] },
    {
      hidden_skills: Array.from({ length: 15 }, (_value, index) => ({
        path: `wasm/imported/imported-skill-${index}`,
      })),
    },
  ];
  for (const settings of invalidSettings) {
    assert.equal(secured.dispatch("plugins", {
      action: "save_config",
      plugin_name: "_skills",
      project_name: "",
      agent_profile: "",
      settings,
    }).status, 400);
  }
  assert.equal(storage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY), null);
});

test("fixed toggle status is honest and mutations cannot disable core ports or enable OAuth", () => {
  assert.deepEqual(
    api.dispatch("plugins", {
      action: "get_toggle_status",
      plugin_name: "_model_config",
    }).body.status,
    "enabled",
  );
  assert.equal(api.dispatch("plugins", {
    action: "toggle_plugin",
    plugin_name: "_commands",
    enabled: true,
  }).status, 200);
  assert.equal(api.dispatch("plugins", {
    action: "toggle_plugin",
    plugin_name: "_commands",
    enabled: false,
  }).status, 409);
  assert.equal(api.dispatch("plugins", {
    action: "toggle_plugin",
    plugin_name: "_oauth",
    enabled: true,
  }).status, 409);
});

test("plugin actions reject unknown ports, scopes, secrets, and extra fields", () => {
  assert.equal(api.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_browser",
  }).status, 404);
  assert.equal(api.dispatch("plugins", {
    action: "get_config",
    plugin_name: "_skills",
    project_name: "host-project",
  }).status, 409);
  assert.equal(api.dispatch("plugins", {
    action: "save_config",
    plugin_name: "_skills",
    project_name: "",
    agent_profile: "",
    settings: { api_key: "must-not-cross" },
  }).status, 400);
  assert.equal(api.dispatch("plugins", {
    action: "get_toggle_status",
    plugin_name: "_skills",
    command: "scan-filesystem",
  }).status, 400);
  assert.equal(api.dispatch("plugins", {
    action: "install_plugin",
    plugin_name: "_skills",
  }).status, 404);
});
