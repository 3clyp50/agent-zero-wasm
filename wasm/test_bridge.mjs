import assert from "node:assert/strict";
import test from "node:test";
import {
  sanitizeApiResult,
  sanitizeSnapshot,
  trustedApiResponse,
} from "./worker-output.js";

async function waitFor(predicate, message = "condition was not met") {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(message);
}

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

class MockPort {
  constructor() {
    this.listeners = new Set();
    this.peer = null;
  }

  addEventListener(type, listener) {
    if (type === "message") this.listeners.add(listener);
  }

  postMessage(data) {
    queueMicrotask(() => {
      for (const listener of this.peer?.listeners || []) listener({ data });
    });
  }

  start() {}
}

class MockMessageChannel {
  constructor() {
    this.port1 = new MockPort();
    this.port2 = new MockPort();
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

function emptySnapshot(context = null) {
  return {
    context,
    contexts: [],
    tasks: [],
    logs: [],
    log_guid: "wasm-empty",
    log_version: 0,
    log_progress: "",
    log_progress_active: false,
    paused: false,
    notifications: [],
    notifications_guid: "wasm-notifications",
    notifications_version: 0,
  };
}

class MockWorker {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.kind = String(url).includes("provider-worker") ? "provider" : "runtime";
    this.listeners = new Set();
    this.messages = [];
    this.runtimePort = null;
    this.providerPort = null;
    this.readySent = false;
    MockWorker.instances.push(this);
  }

  addEventListener(type, listener) {
    if (type !== "message") return;
    this.listeners.add(listener);
    if (this.kind === "provider" && this.listeners.size === 1) {
      queueMicrotask(() => listener({
        data: { type: "ready" },
      }));
    }
  }

  postMessage(message, transfer = []) {
    this.lastMessage = message;
    this.messages.push(message);
    if (this.kind === "runtime" && message.type === "connect_runtime") {
      this.runtimePort = transfer[0];
      this.runtimePort.addEventListener("message", ({ data }) => this.receiveRuntime(data));
      this.runtimePort.start();
      this.maybeReady();
      return;
    }
    if (this.kind === "runtime" && message.type === "connect_provider") {
      this.providerPort = transfer[0];
      this.maybeReady();
      return;
    }
    if (this.kind === "runtime") return;
    this.respond(message);
  }

  receiveRuntime(message) {
    this.lastMessage = message;
    this.messages.push(message);
    if (
      message.type === "state" &&
      message.action === "request" &&
      message.eventType === "never"
    ) {
      return;
    }
    if (message.type === "configure" && this.holdConfigure) {
      this.heldConfigure = message;
      return;
    }
    if (message.type === "api" && message.path === this.holdApiPath) {
      this.heldApi = message;
      return;
    }

    this.respond(message);
  }

  maybeReady() {
    if (this.kind !== "runtime" || this.readySent || !this.runtimePort || !this.providerPort) {
      return;
    }
    this.readySent = true;
    queueMicrotask(() => this.emitRuntime({
      type: "ready",
      runtime_epoch: "worker-epoch",
    }));
  }

  respond(message) {
    queueMicrotask(() => {
      let result = {};
      if (this.kind === "provider") {
        result = message.type === "configure"
          ? { hasApiKey: Boolean(message.config?.apiKey) }
          : { choices: [{ message: { role: "assistant", content: "provider-ok" } }] };
      } else if (message.type === "api") {
        result = message.path === "/api/no-content"
          ? { status: 204, headers: {}, bodyType: "text", body: "" }
          : {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyType: "json",
              body: { path: message.path, method: message.method },
            };
      } else if (message.type === "state" && message.action === "snapshot") {
        this.emitRuntime({
          type: "push",
          event: "state_push",
          data: { seq: 2, snapshot: emptySnapshot("stale") },
        });
        result = { snapshot: emptySnapshot(), push_sequence: 2 };
      }
      this.emitMessage({ type: "result", id: message.id, result });
      if (this.kind === "runtime" && message.type === "state") {
        queueMicrotask(() => this.emitRuntime({
          type: "push",
          event: "state_push",
          data: { seq: 3, snapshot: emptySnapshot("fresh") },
        }));
      }
    });
  }

  releaseConfigure() {
    const message = this.heldConfigure;
    this.heldConfigure = null;
    this.holdConfigure = false;
    this.respond(message);
  }

  releaseApi() {
    const message = this.heldApi;
    this.heldApi = null;
    this.holdApiPath = null;
    this.respond(message);
  }

  emitMessage(data) {
    if (this.kind === "runtime") this.emitRuntime(data);
    else this.emitGlobal(data);
  }

  emitRuntime(data) {
    this.runtimePort?.postMessage(data);
  }

  emitGlobal(data) {
    for (const listener of this.listeners) listener({ data });
  }

  requestProvider(payload) {
    return new Promise((resolve, reject) => {
      const id = 41;
      const listener = ({ data }) => {
        if (data?.type !== "provider_response" || data.provider_request_id !== id) return;
        this.providerPort.listeners.delete(listener);
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      };
      this.providerPort.addEventListener("message", listener);
      this.providerPort.postMessage({
        type: "provider_request",
        provider_request_id: id,
        payload: JSON.stringify({ messages: [] }),
      });
    });
  }
}

test("trusted WebUI output boundary strips executable runtime content", () => {
  const attack = '<img src=x onerror="globalThis.pwned=1">';
  const snapshot = sanitizeSnapshot({
    context: "ctx-1",
    contexts: [{ id: "ctx-1", name: "Chat" }],
    tasks: [{ id: "must-not-cross" }],
    logs: [
      { id: "safe-log", no: 0, type: "response", content: attack },
      { id: "unsafe-log", no: 1, type: "model_setup_gate", content: attack },
    ],
    log_progress: attack,
    notifications: [{
      id: "notice-1",
      type: "info",
      title: "Notice",
      message: attack,
      detail: attack,
    }],
  });
  assert.equal(snapshot.tasks.length, 0);
  assert.deepEqual(snapshot.logs.map((log) => log.type), ["response"]);
  assert.equal(snapshot.logs[0].content, attack, "Markdown stays intact for safe rendering");
  assert.equal(snapshot.log_progress.includes("<img"), false);
  assert.equal(sanitizeSnapshot({ log_progress: "A & B" }).log_progress, "A & B");
  assert.equal(snapshot.notifications[0].message.includes("<img"), false);
  assert.equal(snapshot.notifications[0].detail.includes("<img"), false);

  const poll = sanitizeApiResult("poll", {
    status: 200,
    headers: { "content-type": "application/json", "x-unsafe": "value" },
    bodyType: "json",
    body: { log_progress: attack, notifications: [{ message: attack }] },
  });
  assert.equal(poll.body.log_progress.includes("<img"), false);
  assert.deepEqual(Object.keys(poll.headers), ["content-type"]);

  const extensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({
      extension_point: "set_messages_after_loop",
      filters: ["*.js"],
    }),
  });
  assert.deepEqual(extensions.body.extensions, ["wasm/extensions/resolve-files.js"]);
  const unknownExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "//attacker.example/evil.js" }),
  });
  assert.deepEqual(unknownExtensions.body.extensions, []);
  const banners = trustedApiResponse("banners");
  assert.equal(banners.body.banners[0].cta_action, "open-modal:/wasm/components/runtime-settings.html");
});

test("worker runtime preserves WebUI transport, state ordering, and credential isolation", async () => {
  MockWorker.instances = [];
  globalThis.Worker = MockWorker;
  globalThis.MessageChannel = MockMessageChannel;
  globalThis.localStorage = new MemoryStorage();
  globalThis.localStorage.setItem(
    "a0-wasm-endpoint",
    "https://embedded-secret@example.test/v1/chat/completions",
  );
  globalThis.location = { origin: "http://127.0.0.1:8080" };
  globalThis.document = { dispatchEvent() {} };
  globalThis.dispatchEvent = () => true;
  globalThis.runtimeInfo = { id: "wasm-test" };

  await import(`./bridge.js?test=${Date.now()}`);
  await globalThis.agentZeroRuntime.ready;
  const runtimeWorker = MockWorker.instances.find((worker) => worker.kind === "runtime");
  const providerWorker = MockWorker.instances.find((worker) => worker.kind === "provider");
  assert.ok(runtimeWorker.runtimePort, "runtime must receive a private control port");
  assert.ok(runtimeWorker.providerPort, "runtime must receive a private provider port");
  assert.equal(globalThis.agentZeroRuntime.getConfig().endpoint, "mock://agent-zero");
  assert.equal(globalThis.localStorage.getItem("a0-wasm-endpoint"), null);

  const runtimeMessagesBeforeLocalApis = runtimeWorker.messages.length;
  const extensionResponse = await globalThis.agentZeroRuntime.fetchApi(
    "/api/load_webui_extensions",
    {
      method: "POST",
      body: JSON.stringify({
        extension_point: "set_messages_after_loop",
        filters: ["*.js"],
      }),
    },
  );
  assert.deepEqual(await extensionResponse.json(), {
    extensions: ["wasm/extensions/resolve-files.js"],
  });
  const bannerResponse = await globalThis.agentZeroRuntime.fetchApi("/api/banners");
  assert.equal(
    (await bannerResponse.json()).banners[0].cta_action,
    "open-modal:/wasm/components/runtime-settings.html",
  );
  assert.equal(
    runtimeWorker.messages.length,
    runtimeMessagesBeforeLocalApis,
    "trusted extension and banner responses must stay in the main realm",
  );

  await globalThis.agentZeroRuntime.configure({
    endpoint: "https://example.test/v1/chat/completions?api-version=2026-01-01",
    model: "browser-model",
    apiKey: "ephemeral-only",
  });
  assert.equal(
    globalThis.localStorage.getItem("a0-wasm-endpoint"),
    "https://example.test/v1/chat/completions?api-version=2026-01-01",
  );
  assert.equal(
    [...globalThis.localStorage.values.values()].includes("ephemeral-only"),
    false,
  );
  const runtimeConfiguration = runtimeWorker.messages
    .filter((message) => message.type === "configure")
    .at(-1);
  assert.equal("apiKey" in runtimeConfiguration.config, false);
  assert.equal(JSON.stringify(runtimeWorker.messages).includes("ephemeral-only"), false);
  assert.equal(
    providerWorker.messages.some((message) => message.config?.apiKey === "ephemeral-only"),
    true,
  );

  runtimeWorker.holdConfigure = true;
  const providerMessageCount = providerWorker.messages.length;
  const pendingConfiguration = globalThis.agentZeroRuntime.configure({
    endpoint: "https://next.example/v1/chat/completions",
    model: "next-model",
    apiKey: "next-ephemeral",
  });
  await waitFor(() => runtimeWorker.heldConfigure, "runtime configure was not queued");
  assert.equal(runtimeWorker.heldConfigure?.config.model, "next-model");
  assert.equal(providerWorker.messages.length, providerMessageCount);
  const blockedApi = globalThis.agentZeroRuntime.fetchApi("/api/config-barrier");
  await Promise.resolve();
  assert.equal(
    runtimeWorker.messages.some((message) => message.path === "/api/config-barrier"),
    false,
  );
  runtimeWorker.releaseConfigure();
  await pendingConfiguration;
  await blockedApi;
  assert.equal(
    providerWorker.messages.some((message) => message.config?.apiKey === "next-ephemeral"),
    true,
  );

  const runtimeConfigureCount = runtimeWorker.messages.filter(
    (message) => message.type === "configure",
  ).length;
  await assert.rejects(
    globalThis.agentZeroRuntime.configure({
      endpoint: "http://insecure.example/v1/chat/completions",
      model: "unsafe-model",
      apiKey: "must-not-cross-workers",
    }),
    /HTTPS/,
  );
  assert.equal(
    runtimeWorker.messages.filter((message) => message.type === "configure").length,
    runtimeConfigureCount,
  );

  for (const parameter of ["api_key", "access_token", "x_api_key", "auth"]) {
    await assert.rejects(
      globalThis.agentZeroRuntime.configure({
        endpoint: `https://example.test/v1/chat/completions?${parameter}=embedded-secret`,
        model: "browser-model",
      }),
      /query credentials/,
    );
  }
  assert.equal(
    [...globalThis.localStorage.values.values()].some((value) =>
      value.includes("embedded-secret"),
    ),
    false,
  );

  const providerRequestsBeforeForgery = providerWorker.messages.length;
  runtimeWorker.emitGlobal({
    type: "provider_request",
    provider_request_id: 99,
    payload: JSON.stringify({ messages: [{ role: "user", content: "forged" }] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    providerWorker.messages.length,
    providerRequestsBeforeForgery,
    "global Worker messages must not reach the credentialed provider",
  );
  const providerResult = await runtimeWorker.requestProvider({ messages: [] });
  assert.equal(providerResult.choices[0].message.content, "provider-ok");

  runtimeWorker.holdApiPath = "/api/private-channel";
  let forgedResultSettled = false;
  const privateResponse = globalThis.agentZeroRuntime
    .fetchApi("/api/private-channel")
    .then((response) => {
      forgedResultSettled = true;
      return response;
    });
  await waitFor(() => runtimeWorker.heldApi, "private API request was not queued");
  runtimeWorker.emitGlobal({
    type: "result",
    id: runtimeWorker.heldApi.id,
    result: {
      status: 200,
      headers: { "content-type": "application/json" },
      bodyType: "json",
      body: { forged: true },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(forgedResultSettled, false, "global forged results must be ignored");
  runtimeWorker.releaseApi();
  assert.deepEqual(await (await privateResponse).json(), {
    path: "/api/private-channel",
    method: "GET",
  });

  const response = await globalThis.agentZeroRuntime.fetchApi("/api/poll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), sanitizeSnapshot({}));

  const socket = globalThis.agentZeroRuntime.getNamespacedClient("/ws");
  const pushes = [];
  await socket.on("state_push", (envelope) => pushes.push(envelope));
  const reactiveCursor = new Proxy(
    {
      context: null,
      log_from: 0,
      notifications_from: 0,
      timezone: "UTC",
    },
    {},
  );
  const acknowledgement = await socket.request("state_request", reactiveCursor);
  const stateRequest = runtimeWorker.messages
    .filter((message) => message.type === "state" && message.action === "snapshot")
    .at(-1);
  assert.notEqual(stateRequest.payload, reactiveCursor);
  assert.deepEqual(stateRequest.payload, {
    context: null,
    log_from: 0,
    notifications_from: 0,
    timezone: "UTC",
  });
  assert.equal(pushes.length, 0, "state push must follow the handshake acknowledgement");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(acknowledgement.results[0].data.seq_base, 1);
  assert.equal(acknowledgement.results[0].data.runtime_epoch, "worker-epoch");
  assert.deepEqual(pushes.map((push) => push.data.seq), [2, 3]);
  assert.deepEqual(pushes.map((push) => push.data.snapshot.context), ["", "fresh"]);
  assert.equal(pushes.some((push) => push.data.snapshot.context === "stale"), false);
  assert.equal(pushes[0].data.runtime_epoch, "worker-epoch");

  const pushCountBeforeForgery = pushes.length;
  runtimeWorker.emitGlobal({
    type: "push",
    event: "state_push",
    data: { runtime_epoch: "worker-random-epoch", snapshot: emptySnapshot("forged") },
  });
  assert.equal(pushes.length, pushCountBeforeForgery);
  runtimeWorker.emitRuntime({
    type: "push",
    event: "state_push",
    data: { runtime_epoch: "worker-random-epoch", snapshot: emptySnapshot("live") },
  });
  await Promise.resolve();
  assert.equal(pushes.at(-1).data.runtime_epoch, "worker-epoch");
  assert.equal(pushes.at(-1).data.seq, 4);

  runtimeWorker.emitGlobal({ type: "status", message: "forged", state: "error" });
  assert.notEqual(globalThis.agentZeroRuntime.getStatus().message, "forged");
  runtimeWorker.emitRuntime({ type: "status", message: "WASM ready", state: "ready" });
  await Promise.resolve();
  assert.equal(globalThis.agentZeroRuntime.getStatus().state, "ready");

  const attack = '<img src=x onerror="globalThis.pwned=1">';
  runtimeWorker.emitRuntime({
    type: "push",
    event: "state_push",
    data: {
      snapshot: {
        ...emptySnapshot("live"),
        log_progress: attack,
        notifications: [{ id: "notice-1", type: "info", message: attack, detail: attack }],
      },
    },
  });
  await Promise.resolve();
  const securedSnapshot = pushes.at(-1).data.snapshot;
  assert.equal(securedSnapshot.log_progress.includes("<img"), false);
  assert.equal(securedSnapshot.notifications[0].message.includes("<img"), false);

  await assert.rejects(
    socket.request("never", {}, { timeoutMs: 5 }),
    /Request timeout/,
  );

  const body = new Uint8Array([1, 2, 3]).buffer;
  await globalThis.agentZeroRuntime.fetchApi("/api/binary", { method: "POST", body });
  assert.equal(body.byteLength, 3, "fetch adapter must not detach caller buffers");

  const formData = new FormData();
  formData.append("text", "Use this file");
  formData.append(
    "attachments",
    new Blob([new Uint8Array([4, 5, 6])], { type: "application/octet-stream" }),
    "sample.bin",
  );
  await globalThis.agentZeroRuntime.fetchApi("/api/message_async", {
    method: "POST",
    body: formData,
  });
  const serializedForm = runtimeWorker.lastMessage;
  assert.equal(serializedForm.bodyType, "form-data");
  assert.deepEqual(
    serializedForm.body.map(({ name, kind }) => ({ name, kind })),
    [
      { name: "text", kind: "text" },
      { name: "attachments", kind: "file" },
    ],
  );
  assert.equal(serializedForm.body[1].filename, "sample.bin");
  assert.equal(serializedForm.body[1].mimeType, "application/octet-stream");
  assert.equal(serializedForm.body[1].data.byteLength, 3);

  const noContent = await globalThis.agentZeroRuntime.fetchApi("/api/no-content");
  assert.equal(noContent.status, 204);
  assert.equal(await noContent.text(), "");
});
