import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  API_KEY_MASK,
  PROVIDER_CALL_TYPES,
  PROVIDER_CONTRACT_LIMITS,
  ProviderContractError,
  createProviderContract,
} from "./provider-contract.js";

function errorCode(code) {
  return (error) => error instanceof ProviderContractError && error.code === code;
}

test("requires an injected callback and bounded options", () => {
  assert.throws(() => createProviderContract(), errorCode("invalid-callback"));
  assert.throws(() => createProviderContract(() => {}, { timeoutMs: 0 }), errorCode("invalid-options"));
  assert.throws(() => createProviderContract(() => {}, { timeoutMs: 60_001 }), errorCode("invalid-options"));
  assert.throws(() => createProviderContract(() => {}, { extra: true }), errorCode("invalid-options"));
});

test("status is masked and rejects extra Worker fields", async () => {
  const calls = [];
  const contract = createProviderContract(async (type, payload) => {
    calls.push({ type, payload });
    return { ok: true, provider: payload.provider, hasKey: true };
  });
  assert.deepEqual(await contract.getKeyStatus("OpenAI"), {
    provider: "openai",
    apiKeyMode: "required",
    hasKey: true,
    masked: API_KEY_MASK,
  });
  assert.deepEqual(calls, [{ type: PROVIDER_CALL_TYPES.KEY_STATUS, payload: { provider: "openai" } }]);

  const malicious = "secret-must-not-surface";
  const malformed = createProviderContract(async () => ({
    ok: true,
    provider: "openai",
    hasKey: true,
    value: malicious,
  }));
  await assert.rejects(malformed.getKeyStatus("openai"), (error) => {
    assert.equal(error.code, "malformed-response");
    assert.doesNotMatch(error.message, new RegExp(malicious));
    return true;
  });
});

test("set sends the secret once, clears its payload reference, and returns status only", async () => {
  const secret = "sk-transient-only";
  let payloadReference;
  let observed;
  const contract = createProviderContract(async (type, payload) => {
    assert.equal(type, PROVIDER_CALL_TYPES.KEY_SET);
    payloadReference = payload;
    observed = payload.secret;
    await Promise.resolve();
    assert.equal(payload.secret, secret);
    return { ok: true, provider: payload.provider, hasKey: true };
  });

  const result = await contract.setKey("openai", secret);
  assert.equal(observed, secret);
  assert.equal(payloadReference.secret, "");
  assert.deepEqual(result, {
    provider: "openai",
    apiKeyMode: "required",
    hasKey: true,
    masked: API_KEY_MASK,
  });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(contract), new RegExp(secret));
});

test("Worker errors are replaced and never echo the submitted secret", async () => {
  const secret = "sk-do-not-echo";
  let payloadReference;
  const contract = createProviderContract(async (_type, payload) => {
    payloadReference = payload;
    throw new Error(`upstream rejected ${payload.secret}`);
  });
  await assert.rejects(contract.setKey("openai", secret), (error) => {
    assert.equal(error.code, "worker-failure");
    assert.equal(error.message, "Provider Worker request failed.");
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
  assert.equal(payloadReference.secret, "");
});

test("clear has an exact message and cannot return a stale key status", async () => {
  const contract = createProviderContract(async (type, payload) => {
    assert.equal(type, PROVIDER_CALL_TYPES.KEY_CLEAR);
    assert.deepEqual(payload, { provider: "anthropic" });
    return { ok: true, provider: "anthropic", hasKey: false };
  });
  assert.deepEqual(await contract.clearKey("anthropic"), {
    provider: "anthropic",
    apiKeyMode: "required",
    hasKey: false,
    masked: "",
  });

  const stale = createProviderContract(async () => ({ ok: true, provider: "anthropic", hasKey: true }));
  await assert.rejects(stale.clearKey("anthropic"), errorCode("malformed-response"));
});

test("reveal is fail-closed and never calls or crosses the Worker boundary", async () => {
  let calls = 0;
  const contract = createProviderContract(async () => {
    calls += 1;
    return { ok: true, provider: "openai", value: "must-never-cross" };
  });

  await assert.rejects(contract.revealKey("openai"), errorCode("reveal-unsupported"));
  await assert.rejects(
    contract.revealKey("openai", { transient: true }),
    errorCode("reveal-unsupported"),
  );
  assert.equal(calls, 0);
  assert.equal("KEY_REVEAL" in PROVIDER_CALL_TYPES, false);
});

test("catalog API-key modes gate unsupported and OAuth lifecycle operations", async () => {
  let called = false;
  const contract = createProviderContract(async () => {
    called = true;
    return {};
  });
  await assert.rejects(contract.setKey("ollama", "not-used"), errorCode("api-key-not-supported"));
  await assert.rejects(contract.clearKey("wasm"), errorCode("api-key-not-supported"));
  await assert.rejects(contract.getKeyStatus("codex_oauth"), errorCode("provider-unavailable"));
  await assert.rejects(
    contract.searchModels({ provider: "codex_oauth", modelType: "chat" }),
    errorCode("provider-unavailable"),
  );
  assert.equal(called, false);
});

test("required-key model search performs masked preflight and never sends a secret", async () => {
  const calls = [];
  const contract = createProviderContract(async (type, payload) => {
    calls.push({ type, payload });
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    return {
      ok: true,
      provider: payload.provider,
      models: ["custom/chat", "text-embedding-3-small", "openai/gpt-5.6-terra"],
      source: "provider_endpoint",
      error: "",
    };
  });

  const result = await contract.searchModels({
    provider: "openrouter",
    modelType: "chat",
    query: "",
  });
  assert.equal(calls[0].type, PROVIDER_CALL_TYPES.KEY_STATUS);
  assert.equal(calls[1].type, PROVIDER_CALL_TYPES.MODEL_SEARCH);
  assert.deepEqual(Object.keys(calls[1].payload).sort(), [
    "apiBase",
    "maxResults",
    "modelType",
    "provider",
    "query",
    "request",
  ]);
  assert.doesNotMatch(JSON.stringify(calls[1]), /secret|apiKey|token/i);
  assert.equal(calls[1].payload.request.credential.name, "Authorization");
  assert.ok(result.models.includes("custom/chat"));
  assert.ok(result.models.includes("openai/gpt-5.6-sol"));
  assert.equal(result.models.includes("text-embedding-3-small"), false);
});

test("required-key search stops before model request when key is absent", async () => {
  const calls = [];
  const contract = createProviderContract(async (type, payload) => {
    calls.push(type);
    return { ok: true, provider: payload.provider, hasKey: false };
  });
  await assert.rejects(
    contract.searchModels({ provider: "openai", modelType: "chat" }),
    errorCode("api-key-required"),
  );
  assert.deepEqual(calls, [PROVIDER_CALL_TYPES.KEY_STATUS]);
});

test("optional and no-key searches carry metadata but no credential material", async () => {
  const payloads = [];
  const contract = createProviderContract(async (type, payload) => {
    assert.equal(type, PROVIDER_CALL_TYPES.MODEL_SEARCH);
    payloads.push(payload);
    return { ok: true, provider: payload.provider, models: [], source: "none", error: "" };
  });

  await contract.searchModels({ provider: "other", modelType: "chat", apiBase: "https://example.test/v1" });
  await contract.searchModels({ provider: "ollama", modelType: "chat", apiBase: "http://127.0.0.1:11434" });
  assert.equal(payloads[0].request, null);
  assert.equal(payloads[1].request.credential, null);
  assert.equal(payloads[1].request.url, "http://127.0.0.1:11434/api/tags");
  assert.doesNotMatch(JSON.stringify(payloads), /secret|apiKey|token/i);
});

test("model search discards raw Worker error text", async () => {
  const leaked = "sk-upstream-leak";
  const contract = createProviderContract(async (type, payload) => {
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    return { ok: true, provider: payload.provider, models: [], source: "provider_endpoint", error: leaked };
  });
  const result = await contract.searchModels({ provider: "openai" });
  assert.equal(result.warning, true);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(leaked));

  const failed = createProviderContract(async (type, payload) => {
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    return { ok: false, provider: payload.provider, models: [], source: "none", error: leaked };
  });
  await assert.rejects(failed.searchModels({ provider: "openai" }), (error) => {
    assert.equal(error.code, "model-search-failed");
    assert.doesNotMatch(error.message, new RegExp(leaked));
    return true;
  });

  const sourceEcho = createProviderContract(async (type, payload) => {
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    return { ok: true, provider: payload.provider, models: [], source: leaked, error: "" };
  });
  await assert.rejects(sourceEcho.searchModels({ provider: "openai" }), (error) => {
    assert.equal(error.code, "malformed-response");
    assert.doesNotMatch(error.message, new RegExp(leaked));
    return true;
  });
});

test("malformed Worker replies fail closed", async () => {
  const replies = [
    null,
    [],
    { ok: true, provider: "wrong", hasKey: true },
    { ok: "yes", provider: "openai", hasKey: true },
    { ok: true, provider: "openai", hasKey: "yes" },
  ];
  for (const reply of replies) {
    const contract = createProviderContract(async () => reply);
    await assert.rejects(contract.getKeyStatus("openai"), errorCode("malformed-response"));
  }

  const hugeModels = Array.from({ length: PROVIDER_CONTRACT_LIMITS.models + 1 }, (_, index) => `model-${index}`);
  const search = createProviderContract(async (type, payload) => {
    if (type === PROVIDER_CALL_TYPES.KEY_STATUS) {
      return { ok: true, provider: payload.provider, hasKey: true };
    }
    return { ok: true, provider: payload.provider, models: hugeModels, source: "provider", error: "" };
  });
  await assert.rejects(search.searchModels({ provider: "openai" }), errorCode("malformed-response"));
});

test("timeouts are bounded, public, and clear transient payload references", async () => {
  const secret = "sk-timeout-secret";
  let payloadReference;
  const contract = createProviderContract(
    async (_type, payload) => {
      payloadReference = payload;
      return await new Promise(() => {});
    },
    { timeoutMs: 10 },
  );
  await assert.rejects(contract.setKey("openai", secret), (error) => {
    assert.equal(error.code, "timeout");
    assert.equal(error.message, "Provider Worker request timed out.");
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
  assert.equal(payloadReference.secret, "");
});

test("input limits reject malformed IDs, secrets, queries, endpoints, and actions", async () => {
  const contract = createProviderContract(async () => ({}));
  await assert.rejects(contract.getKeyStatus("../../openai"), errorCode("invalid-provider"));
  await assert.rejects(contract.getKeyStatus("not_in_catalog"), errorCode("unknown-provider"));
  await assert.rejects(contract.setKey("openai", ""), errorCode("invalid-secret"));
  await assert.rejects(
    contract.setKey("openai", "x".repeat(PROVIDER_CONTRACT_LIMITS.secret + 1)),
    errorCode("invalid-secret"),
  );
  await assert.rejects(contract.setKey("openai", " key-with-space "), errorCode("invalid-secret"));
  await assert.rejects(
    contract.searchModels({ provider: "openai", query: "x".repeat(PROVIDER_CONTRACT_LIMITS.query + 1) }),
    errorCode("invalid-options"),
  );
  await assert.rejects(
    contract.searchModels({ provider: "openai", apiBase: "x".repeat(PROVIDER_CONTRACT_LIMITS.apiBase + 1) }),
    errorCode("invalid-options"),
  );
  await assert.rejects(
    contract.searchModels({ provider: "openai", modelType: "audio" }),
    errorCode("invalid-options"),
  );
  await assert.rejects(
    contract.searchModels({ provider: "openai", action: "delete" }),
    errorCode("invalid-options"),
  );
});

test("contract source has no browser storage, DOM, Pyodide, or logging hooks", async () => {
  const source = await readFile(new URL("./provider-contract.js", import.meta.url), "utf8");
  for (const forbidden of [
    /localStorage/,
    /indexedDB/i,
    /\bdocument\b/,
    /\bwindow\b/,
    /pyodide/i,
    /console\s*\./,
    /location\s*\./,
  ]) {
    assert.doesNotMatch(source, forbidden);
  }
});
