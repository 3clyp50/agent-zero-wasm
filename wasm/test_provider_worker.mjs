import assert from "node:assert/strict";
import test from "node:test";

test("provider worker keeps credentials private and redacts provider output", async () => {
  const secret = "provider-secret-sentinel";
  const posted = [];
  const requests = [];
  let messageHandler;
  let oversizedResponse = false;

  globalThis.postMessage = (message) => posted.push(message);
  globalThis.addEventListener = (type, listener) => {
    if (type === "message") messageHandler = listener;
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(
      JSON.stringify(options?.method === "GET"
        ? { data: [{ id: "gpt-browser-test" }, { id: "gpt-browser-test" }] }
        : { choices: [{ message: { role: "assistant", content: secret } }] }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(oversizedResponse ? { "content-length": "10000001" } : {}),
        },
      },
    );
  };

  await import(`./provider-worker.js?test=${Date.now()}`);
  assert.deepEqual(posted.shift(), { type: "ready" });
  assert.equal(typeof messageHandler, "function");

  await messageHandler({
    data: {
      id: 1,
      type: "configure",
      config: {
        endpoint: "https://provider.example/v1/chat/completions",
        model: "safe-model",
        apiKey: secret,
      },
    },
  });
  assert.deepEqual(posted.shift(), {
    type: "result",
    id: 1,
    result: {
      endpoint: "https://provider.example/v1/chat/completions",
      model: "safe-model",
      maxTurns: 8,
      hasApiKey: true,
    },
  });

  await messageHandler({ data: { id: 10, type: "key_status", provider: "openai" } });
  assert.deepEqual(posted.shift().result, { ok: true, provider: "openai", hasKey: false });
  await messageHandler({ data: { id: 11, type: "key_set", provider: "openai", secret } });
  assert.deepEqual(posted.shift().result, { ok: true, provider: "openai", hasKey: true });
  await messageHandler({
    data: {
      id: 12,
      type: "model_search",
      provider: "openai",
      modelType: "chat",
      maxResults: 10,
      request: {
        provider: "openai",
        kind: "chat",
        url: "https://api.openai.com/v1/models",
        method: "GET",
        format: "openai",
        params: {},
        headers: {},
        credential: { mode: "header", name: "Authorization", scheme: "Bearer" },
        alternateUrls: [],
      },
    },
  });
  assert.deepEqual(posted.shift().result, {
    ok: true,
    provider: "openai",
    models: ["gpt-browser-test"],
    source: "provider_endpoint",
    error: "",
  });
  assert.equal(requests.at(-1).options.headers.Authorization, `Bearer ${secret}`);
  await messageHandler({ data: { id: 121, type: "key_set", provider: "google", secret } });
  assert.deepEqual(posted.shift().result, { ok: true, provider: "google", hasKey: true });
  await messageHandler({
    data: {
      id: 122,
      type: "model_search",
      provider: "google",
      modelType: "chat",
      maxResults: 10,
      request: {
        provider: "google",
        kind: "chat",
        url: "https://generativelanguage.googleapis.com/v1beta/models",
        method: "GET",
        format: "google",
        params: { pageSize: "1000" },
        headers: {},
        credential: { mode: "header", name: "x-goog-api-key" },
        alternateUrls: [],
      },
    },
  });
  assert.equal(posted.shift().result.error, "");
  assert.equal(requests.at(-1).url.includes(secret), false);
  assert.equal(requests.at(-1).options.headers["x-goog-api-key"], secret);
  await messageHandler({ data: { id: 13, type: "key_clear", provider: "openai" } });
  assert.deepEqual(posted.shift().result, { ok: true, provider: "openai", hasKey: false });
  await messageHandler({ data: { id: 14, type: "key_reveal", provider: "openai" } });
  assert.match(posted.shift().error, /Unknown provider action/);

  globalThis.fetch = async () => {
    throw new Error("late global fetch replacement must not run");
  };
  await messageHandler({
    data: {
      id: 2,
      type: "request",
      payload: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    },
  });

  assert.equal(requests.length, 3);
  assert.equal(requests.at(-1).options.headers.Authorization, `Bearer ${secret}`);
  const response = posted.shift();
  assert.equal(response.type, "result");
  assert.equal(response.id, 2);
  assert.equal(response.result.choices[0].message.content, "[REDACTED]");
  assert.equal(JSON.stringify(response).includes(secret), false);

  await messageHandler({
    data: {
      id: 20,
      type: "configure",
      config: {
        provider: "openrouter",
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
        model: "openai/gpt-browser-test",
        apiKey: "",
      },
    },
  });
  assert.deepEqual(posted.shift().result, {
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "openai/gpt-browser-test",
    maxTurns: 8,
    hasApiKey: false,
  });
  const requestsBeforeProviderSwitch = requests.length;
  await messageHandler({
    data: {
      id: 21,
      type: "request",
      payload: JSON.stringify({ messages: [{ role: "user", content: "new provider" }] }),
    },
  });
  const switchedProviderResponse = posted.shift();
  assert.match(switchedProviderResponse.error, /API key is required/);
  assert.equal(requests.length, requestsBeforeProviderSwitch);
  assert.equal(JSON.stringify(switchedProviderResponse).includes(secret), false);

  await messageHandler({
    data: {
      id: 22,
      type: "configure",
      config: {
        provider: "other",
        endpoint: "https://provider.example/v1/chat/completions",
        model: "safe-model",
        apiKey: "",
      },
    },
  });
  assert.equal(posted.shift().result.hasApiKey, true);

  oversizedResponse = true;
  await messageHandler({
    data: {
      id: 4,
      type: "request",
      payload: JSON.stringify({ messages: [] }),
    },
  });
  assert.match(posted.shift().error, /exceeds 10 MB/);
  oversizedResponse = false;

  await messageHandler({
    data: {
      id: 3,
      type: "configure",
      config: {
        endpoint: "http://provider.example/v1/chat/completions",
        model: "safe-model",
        apiKey: secret,
      },
    },
  });
  assert.match(posted.shift().error, /HTTPS/);
});
