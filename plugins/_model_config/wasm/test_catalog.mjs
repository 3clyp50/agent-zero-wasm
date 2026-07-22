import assert from "node:assert/strict";
import test from "node:test";

import {
  CATALOG_PRESETS,
  CHAT_PROVIDERS,
  EMBEDDING_PROVIDERS,
  FALLBACK_PRESETS,
  PROVIDER_CATALOG,
  WASM_PRESET,
  filterModelNames,
  getProvider,
  getProviderOptions,
  getStaticModels,
  mergeModelCatalog,
  parseModelList,
  resolveModelListRequest,
} from "./catalog.js";

test("catalog preserves upstream provider coverage and ordering", () => {
  assert.equal(CHAT_PROVIDERS.length, 33); // wasm + 28 core + 4 gated OAuth
  assert.equal(EMBEDDING_PROVIDERS.length, 17); // wasm + 16 core
  assert.equal(CHAT_PROVIDERS[0].id, "wasm");
  assert.equal(CHAT_PROVIDERS[1].id, "a0_venice");
  assert.equal(CHAT_PROVIDERS.at(-1).id, "xai_grok_oauth");
  assert.equal(EMBEDDING_PROVIDERS.at(-1).id, "other");
  assert.deepEqual(Object.keys(PROVIDER_CATALOG), ["chat", "embedding"]);
});

test("offline WASM is first class while unsupported embedding is explicit", () => {
  const chat = getProvider("chat", "wasm");
  assert.equal(chat.availability, "available");
  assert.equal(chat.selectable, true);
  assert.equal(chat.apiKeyMode, "none");
  assert.deepEqual(getStaticModels("chat", "wasm"), ["agent-zero-wasm-demo"]);

  const embedding = getProvider("embedding", "wasm");
  assert.equal(embedding.availability, "unavailable");
  assert.equal(embedding.selectable, false);
  assert.equal(embedding.gate, "wasm-embedding-unavailable");
});

test("OAuth providers are catalogued but cannot be selected", () => {
  for (const id of ["codex_oauth", "github_copilot_oauth", "gemini_api_oauth", "xai_grok_oauth"]) {
    const provider = getProvider("chat", id);
    assert.equal(provider.apiKeyMode, "oauth");
    assert.equal(provider.availability, "unavailable");
    assert.equal(provider.selectable, false);
    assert.equal(provider.gate, "oauth-backend-unavailable");
    assert.equal(resolveModelListRequest("chat", id), null);
  }
  assert.equal(getProviderOptions("chat", { includeUnavailable: false }).some(({ value }) => value.endsWith("_oauth")), false);
});

test("API key modes follow provider metadata without carrying keys", () => {
  assert.equal(getProvider("chat", "openai").apiKeyMode, "required");
  assert.equal(getProvider("chat", "ollama").apiKeyMode, "none");
  assert.equal(getProvider("chat", "other").apiKeyMode, "optional");
  assert.equal(getProvider("embedding", "huggingface").apiKeyMode, "none");

  const serialized = JSON.stringify({ PROVIDER_CATALOG, FALLBACK_PRESETS, WASM_PRESET });
  assert.doesNotMatch(serialized, /"(?:api_key|apiKey|token|secret|password)"\s*:/i);
  assert.throws(
    () => resolveModelListRequest("chat", "openai", { apiKey: "forbidden" }),
    /Unsupported catalog option: apiKey/,
  );
});

test("selectable browser defaults never expose Docker-only host aliases", () => {
  for (const providers of Object.values(PROVIDER_CATALOG)) {
    for (const provider of providers.filter(({ selectable }) => selectable)) {
      assert.doesNotMatch(provider.defaultApiBase, /host\.docker\.internal/);
      assert.doesNotMatch(provider.modelList?.defaultBase || "", /host\.docker\.internal/);
    }
  }
  const lmStudio = getProvider("chat", "lm_studio");
  assert.equal(lmStudio.sourceDefaultApiBase, "http://host.docker.internal:1234/v1");
  assert.equal(lmStudio.defaultApiBase, "http://127.0.0.1:1234/v1");
  assert.equal(lmStudio.modelList.sourceDefaultBase, "http://host.docker.internal:1234");
  assert.equal(lmStudio.modelList.defaultBase, "http://127.0.0.1:1234");
});

test("fallback presets remain source compatible and Default stays first", () => {
  assert.deepEqual(FALLBACK_PRESETS.map(({ name }) => name), ["Default", "Efficiency", "Power"]);
  assert.equal(FALLBACK_PRESETS[0].chat.name, "openai/gpt-5.6-terra");
  assert.equal(FALLBACK_PRESETS[0].utility.name, "google/gemini-3.1-flash-lite");
  assert.equal(FALLBACK_PRESETS[0].embedding.name, "sentence-transformers/all-MiniLM-L6-v2");
  assert.equal(CATALOG_PRESETS[0].name, "Default");
  assert.equal(CATALOG_PRESETS[1], WASM_PRESET);
  assert.ok(Object.isFrozen(FALLBACK_PRESETS[0].chat));
});

test("model-list request metadata mirrors upstream resolution without secrets", () => {
  assert.deepEqual(resolveModelListRequest("chat", "google"), {
    provider: "google",
    kind: "chat",
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    method: "GET",
    format: "google",
    params: { pageSize: "1000" },
    headers: {},
    credential: { mode: "header", name: "x-goog-api-key" },
    alternateUrls: [],
  });

  const openRouter = resolveModelListRequest("chat", "openrouter");
  assert.equal(openRouter.url, "https://openrouter.ai/api/v1/models");
  assert.equal(openRouter.headers["X-Title"], "Agent Zero");
  assert.deepEqual(openRouter.credential, { mode: "header", name: "Authorization", scheme: "Bearer" });

  const local = resolveModelListRequest("chat", "vllm", { apiBase: "http://127.0.0.1:8000/v1" });
  assert.equal(local.url, "http://127.0.0.1:8000/v1/models");
  assert.equal(local.credential, null);

  const ollama = resolveModelListRequest("chat", "ollama", { apiBase: "http://127.0.0.1:11434" });
  assert.equal(ollama.url, "http://127.0.0.1:11434/api/tags");
  assert.deepEqual(ollama.alternateUrls, ["http://127.0.0.1:11434/api/ps"]);
  assert.equal(ollama.format, "ollama");

  const ollamaOpenAi = resolveModelListRequest("chat", "ollama", { apiBase: "http://127.0.0.1:11434/v1" });
  assert.equal(ollamaOpenAi.url, "http://127.0.0.1:11434/v1/models");
  assert.equal(ollamaOpenAi.format, "openai");
});

test("embedding model listing inherits chat metadata like upstream", () => {
  const request = resolveModelListRequest("embedding", "openai");
  assert.equal(request.kind, "embedding");
  assert.equal(request.url, "https://api.openai.com/v1/models");
});

test("endpoint validation rejects embedded credentials", () => {
  assert.throws(
    () => resolveModelListRequest("chat", "other", { apiBase: "https://user:pass@example.test/v1" }),
    /Credentials are not allowed/,
  );
  assert.throws(
    () => resolveModelListRequest("chat", "other", { apiBase: "https://example.test/v1?api_key=nope" }),
    /query parameters/,
  );
  assert.throws(
    () => resolveModelListRequest("chat", "other", { apiBase: "https://example.test/v1#token" }),
    /Fragments are not allowed/,
  );
});

test("provider response formats parse consistently", () => {
  assert.deepEqual(parseModelList({ data: [{ id: "gpt-a" }, "gpt-b"] }), ["gpt-a", "gpt-b"]);
  assert.deepEqual(parseModelList({ models: [{ name: "llama" }] }, "ollama"), ["llama"]);
  assert.deepEqual(parseModelList({ models: [{ name: "models/gemini" }] }, "google"), ["gemini"]);
  assert.deepEqual(parseModelList([{ id: "one" }, { name: "two" }]), ["one", "two"]);
});

test("chat filtering matches upstream exclusions, sorting, and search", () => {
  const models = filterModelNames(
    ["zeta-chat", "text-embedding-3-small", "Alpha-chat", "gpt-image-1", "zeta-chat", ""],
    { kind: "chat" },
  );
  assert.deepEqual(models, ["Alpha-chat", "zeta-chat"]);
  assert.deepEqual(filterModelNames(models, { kind: "chat", query: "alpha" }), ["Alpha-chat"]);
  assert.deepEqual(
    filterModelNames(["text-embedding-3-small", "embed-large"], { kind: "embedding" }),
    ["embed-large", "text-embedding-3-small"],
  );
});

test("static and remote models merge without duplicates", () => {
  const models = mergeModelCatalog("chat", "openrouter", ["openai/gpt-5.6-terra", "custom/chat"]);
  assert.equal(models.filter((name) => name === "openai/gpt-5.6-terra").length, 1);
  assert.ok(models.includes("custom/chat"));
});
