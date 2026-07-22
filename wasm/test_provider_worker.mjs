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
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: secret } }],
      }),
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

  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${secret}`);
  const response = posted.shift();
  assert.equal(response.type, "result");
  assert.equal(response.id, 2);
  assert.equal(response.result.choices[0].message.content, "[REDACTED]");
  assert.equal(JSON.stringify(response).includes(secret), false);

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
