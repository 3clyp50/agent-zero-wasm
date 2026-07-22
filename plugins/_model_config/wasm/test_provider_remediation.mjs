import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadModelConfigStore(fetchApi) {
  const source = await readFile(new URL("../webui/model-config-store.js", import.meta.url), "utf8");
  const executable = source
    .replace('import { createStore } from "/js/AlpineStore.js";', 'const createStore = (_name, state) => state;')
    .replace('import { fetchApi } from "/js/api.js";', 'const fetchApi = globalThis.__modelConfigFetchStub;')
    .replace('import { store as pluginSettingsStore } from "/components/plugins/plugin-settings-store.js";', 'const pluginSettingsStore = {};')
    .replace('import { apiKeysState, apiKeysMethods } from "/plugins/_model_config/webui/api-keys-mixin.js";', 'const apiKeysState = {}; const apiKeysMethods = {};')
    .replace('import { switcherState, switcherMethods } from "/plugins/_model_config/webui/switcher-mixin.js";', 'const switcherState = {}; const switcherMethods = {};');
  globalThis.__modelConfigFetchStub = fetchApi;
  return import(`data:text/javascript;base64,${Buffer.from(executable).toString("base64")}`);
}

test("explicit blank offline embedding survives normalization, editor creation, and save while missing inherits Default", async () => {
  const requests = [];
  const { store } = await loadModelConfigStore(async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    return { ok: true, json: async () => ({ presets: request.presets }) };
  });
  const raw = [
    {
      name: "Default",
      chat: { provider: "openrouter", name: "main", kwargs: {} },
      utility: { provider: "openrouter", name: "utility", kwargs: {} },
      embedding: { provider: "huggingface", name: "default-embedding", kwargs: {} },
    },
    {
      name: "WebAssembly Offline",
      chat: { provider: "wasm", name: "agent-zero-wasm-demo", kwargs: {} },
      utility: { provider: "wasm", name: "agent-zero-wasm-demo", kwargs: {} },
      embedding: { provider: "", name: "", kwargs: {} },
    },
    { name: "Inherited", chat: { provider: "wasm", name: "agent-zero-wasm-demo", kwargs: {} } },
  ];

  store.globalPresets = store._normalizePresets(raw);
  const offline = store.globalPresets.find((preset) => preset.name === "WebAssembly Offline");
  const inherited = store.globalPresets.find((preset) => preset.name === "Inherited");
  assert.deepEqual({ provider: offline.embedding.provider, name: offline.embedding.name }, { provider: "", name: "" });
  assert.deepEqual(
    { provider: inherited.embedding.provider, name: inherited.embedding.name },
    { provider: "huggingface", name: "default-embedding" },
  );

  store.persistAllDirtyApiKeys = async () => ({ ok: true });
  const editor = store.createPresetEditor("WebAssembly Offline");
  assert.deepEqual(
    { provider: editor.selectedPreset.embedding.provider, name: editor.selectedPreset.embedding.name },
    { provider: "", name: "" },
  );
  assert.equal(await editor.savePresets(), true);

  const saved = requests.find((request) => request.action === "save").presets
    .find((preset) => preset.name === "WebAssembly Offline");
  assert.deepEqual(saved.embedding, { provider: "", name: "", api_base: "" });
});

test("model field has slot-named keyboard controls and invalidates searches after a provider change", async () => {
  const [field, apiKeys] = await Promise.all([
    readFile(new URL("../webui/model-field.html", import.meta.url), "utf8"),
    readFile(new URL("../webui/api-keys.html", import.meta.url), "utf8"),
  ]);

  assert.match(field, /requestId: 0/);
  assert.match(field, /if \(requestId !== this\.requestId \|\| provider !== _prov\) return/);
  assert.match(field, /resetSearch\(\).*this\.open = false/s);
  assert.match(field, /class="model-search-status" role="status" aria-live="polite" aria-atomic="true"[\s\S]*error \|\| 'No models found'/);
  assert.match(field, /role="status" x-show="results\.length === 0" x-text="error \|\| 'No models found'"/);
  assert.match(field, /:aria-label="modelType \+ ' model provider'"/);
  assert.match(field, /:aria-label="modelType \+ ' model API base URL'"/);
  assert.match(field, /:aria-label="modelType \+ ' model requests per minute limit'"/);
  assert.match(field, /:aria-label="modelType \+ ' model additional parameters'"/);
  assert.match(field, /<button type="button" role="option" class="model-search-item matched"/);
  assert.match(field, /<button type="button" role="option" class="model-search-item"/);
  assert.match(field, /<button type="button" class="eye-toggle"/);
  assert.match(field, /:aria-pressed="showKey"/);
  assert.match(field, /<button type="button" class="advanced-toggle"[\s\S]*:aria-controls="modelType \+ '-model-advanced-settings'"[\s\S]*:aria-expanded="advOpen"/);
  assert.match(field, /<div class="advanced-body" :id="modelType \+ '-model-advanced-settings'"/);
  assert.match(apiKeys, /:aria-label="provider\.label \+ ' API key'"/);
  assert.match(apiKeys, /<button type="button" class="eye-toggle"/);
  assert.match(apiKeys, /:aria-label="\(showKey \? 'Hide ' : 'Show '\) \+ provider\.label \+ ' API key'"/);
});
