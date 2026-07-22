import assert from "node:assert/strict";
import test from "node:test";
import { BROWSER_PLUGIN_CONFIG_STORAGE_KEY } from "./plugin-api.js";
import { getChatCompactionBinding } from "../plugins/_chat_compaction/wasm/browser-api.js";
import { createCompactionRuntime } from "../plugins/_chat_compaction/wasm/runtime.js";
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
  static holdRuntimeReady = false;

  constructor(url) {
    this.url = url;
    this.kind = String(url).includes("provider-worker") ? "provider" : "runtime";
    this.listeners = new Set();
    this.messages = [];
    this.runtimePort = null;
    this.providerPort = null;
    this.readySent = false;
    this.keys = new Set();
    this.holdProviderRequests = false;
    this.heldProviderRequest = null;
    this.chatLoadSequence = 0;
    this.chatLoadResult = null;
    this.failNextApiPath = null;
    this.createdContextSequence = 0;
    this.histories = new Map();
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
    if (message.type === "goal_tool_response") return;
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
    if (MockWorker.holdRuntimeReady) return;
    this.readySent = true;
    queueMicrotask(() => this.emitRuntime({
      type: "ready",
      runtime_epoch: "worker-epoch",
    }));
  }

  respond(message) {
    queueMicrotask(() => {
      let result = {};
      let completedTurn = null;
      let delayedTurnEnd = false;
      if (this.kind === "provider") {
        if (["request", "request_for_config"].includes(message.type) && this.holdProviderRequests) {
          this.heldProviderRequest = message;
          return;
        }
        if (message.type === "configure") {
          result = { hasApiKey: Boolean(message.config?.apiKey) };
        } else if (message.type === "key_status") {
          result = { ok: true, provider: message.provider, hasKey: this.keys.has(message.provider) };
        } else if (message.type === "key_set") {
          this.keys.add(message.provider);
          result = { ok: true, provider: message.provider, hasKey: true };
        } else if (message.type === "key_clear") {
          this.keys.delete(message.provider);
          result = { ok: true, provider: message.provider, hasKey: false };
        } else if (message.type === "model_search") {
          result = { ok: true, provider: message.provider, models: [], source: "none", error: "" };
        } else {
          result = { choices: [{ message: { role: "assistant", content: "provider-ok" } }] };
        }
      } else if (message.type === "api") {
        if (message.path === this.failNextApiPath) {
          this.failNextApiPath = null;
          result = {
            status: 409,
            headers: { "content-type": "application/json" },
            bodyType: "json",
            body: { error: "Synthetic worker rejection" },
          };
        } else if (message.path === "/api/chat_create") {
          result = {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyType: "json",
            body: { ok: true, ctxid: `task-context-${++this.createdContextSequence}` },
          };
        } else if (message.path === "/api/message_async") {
          const context = message.body?.find?.((record) => (
            record?.kind === "text" && record?.name === "context"
          ))?.value || "new-chat";
          const turnId = `mock-turn-${this.messages.length}`;
          this.emitRuntime({ type: "turn_begin", context, turn_id: turnId });
          completedTurn = { context, turn_id: turnId };
          result = {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyType: "json",
            body: { message: "Message received.", context },
          };
        } else result = message.path === "/api/no-content"
          ? { status: 204, headers: {}, bodyType: "text", body: "" }
          : {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyType: "json",
              body: { path: message.path, method: message.method },
            };
      } else if (message.type === "chat_export") {
        result = {
          ctxid: message.context,
          content: JSON.stringify({
            format: "agent-zero-wasm-chat",
            version: 1,
            chat: {
              id: message.context,
              name: "Exported chat",
              created_at: "2026-07-22T00:00:00+00:00",
              last_message: "2026-07-22T00:00:00+00:00",
              messages: [{ role: "user", content: "export me" }],
            },
            skills: { version: 1, active: [], hidden: [] },
          }),
        };
      } else if (message.type === "chat_load") {
        result = this.chatLoadResult || {
          ctxids: message.chats.map(() => `imported-${++this.chatLoadSequence}`),
        };
      } else if (message.type === "nudge_continue") {
        const turnId = `replacement-turn-${this.messages.length}`;
        this.emitRuntime({
          type: "turn_begin",
          context: message.context,
          turn_id: turnId,
        });
        completedTurn = { context: message.context, turn_id: turnId };
        delayedTurnEnd = true;
        result = {
          message: "Process reset, agent nudged.",
          ctxid: message.context,
          turn_id: turnId,
        };
      } else if (message.type === "history_read") {
        const history = this.histories.get(message.context) || [
          { role: "user", content: "Task input" },
          { role: "assistant", content: "Task completed through the agent Worker." },
        ];
        result = {
          context: message.context,
          history: structuredClone(history),
        };
      } else if (message.type === "history_write") {
        this.histories.set(message.context, structuredClone(message.history));
        result = { context: message.context, history: structuredClone(message.history) };
      } else if (message.type === "state" && message.action === "snapshot") {
        this.emitRuntime({
          type: "push",
          event: "state_push",
          data: { seq: 2, snapshot: emptySnapshot("stale") },
        });
        result = { snapshot: emptySnapshot(), push_sequence: 2 };
      }
      this.emitMessage({ type: "result", id: message.id, result });
      if (completedTurn) {
        const finish = () => this.emitRuntime({ type: "turn_end", ...completedTurn });
        if (delayedTurnEnd) setTimeout(finish, 0);
        else queueMicrotask(finish);
      }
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

  releaseProviderRequest(result = {
    choices: [{ message: { role: "assistant", content: "delayed-provider-ok" } }],
  }) {
    const message = this.heldProviderRequest;
    this.heldProviderRequest = null;
    this.holdProviderRequests = false;
    if (!message) return;
    queueMicrotask(() => this.emitGlobal({ type: "result", id: message.id, result }));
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

  requestProvider(
    payload,
    { context = "ctx-provider", turnId = "turn-provider" } = {},
  ) {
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
        context,
        turn_id: turnId,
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
  const queued = sanitizeSnapshot({
    contexts: [{
      id: "ctx-queue",
      message_queue: [{
        id: "queued-one",
        seq: 1,
        text: "x".repeat(101),
        attachments: [
          "safe/nested.txt",
          "../not-executable",
          "C:/host-secret.txt",
          `${"a".repeat(241)}/wide.txt`,
          `${"é".repeat(512)}/too-many-bytes.txt`,
        ],
        attachment_count: 999,
      }],
    }],
  }).contexts[0].message_queue[0];
  assert.equal(queued.text, "x".repeat(100) + "...");
  assert.deepEqual(queued.attachments, ["safe/nested.txt"]);
  assert.equal(queued.attachment_count, 1);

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
  const skillExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "initFw_end", filters: ["*.js"] }),
  });
  assert.deepEqual(skillExtensions.body.extensions, [
    "plugins/_skills/extensions/webui/initFw_end/skills-menu-injector.js",
  ]);
  const commandMenuExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "chat-input-box-start", filters: ["*.html"] }),
  });
  assert.deepEqual(commandMenuExtensions.body.extensions, [
    "plugins/_commands/extensions/webui/chat-input-box-start/commands-menu.html",
  ]);
  const commandSendExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "send_message_before", filters: ["*.js"] }),
  });
  assert.deepEqual(commandSendExtensions.body.extensions, [
    "plugins/_commands/extensions/webui/send_message_before/_10_resolve_slash_command.js",
  ]);
  const modelSwitcherExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "chat-input-progress-start", filters: ["*.html"] }),
  });
  assert.deepEqual(modelSwitcherExtensions.body.extensions, [
    "plugins/_model_config/extensions/webui/chat-input-progress-start/model-switcher.html",
    "plugins/_goal/extensions/webui/chat-input-progress-start/goal-strip.html",
  ]);
  const modelRefreshExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "apply_snapshot_before", filters: ["*.js"] }),
  });
  assert.deepEqual(modelRefreshExtensions.body.extensions, [
    "plugins/_model_config/extensions/webui/apply_snapshot_before/refresh-switcher.js",
  ]);
  assert.deepEqual(
    trustedApiResponse("load_webui_extensions", {
      body: JSON.stringify({ extension_point: "sidebar-quick-actions-main-start", filters: ["*.html"] }),
    }).body.extensions,
    [
      "wasm/components/runtime-action.html",
      "plugins/_memory/extensions/webui/_sidebar-quick-actions-main-start/memory-entry.html",
    ],
  );
  assert.deepEqual(
    trustedApiResponse("load_webui_extensions", {
      body: JSON.stringify({ extension_point: "sidebar-quick-actions-dropdown-start", filters: ["*.html"] }),
    }).body.extensions,
    ["plugins/_memory/extensions/webui/sidebar-quick-actions-dropdown-start/memory-entry.html"],
  );
  const unknownExtensions = trustedApiResponse("load_webui_extensions", {
    body: JSON.stringify({ extension_point: "//attacker.example/evil.js" }),
  });
  assert.deepEqual(unknownExtensions.body.extensions, []);
  const banners = trustedApiResponse("banners");
  assert.equal(banners.body.banners[0].cta_action, "open-modal:/wasm/components/runtime-settings.html");
});

test("worker runtime preserves WebUI transport, state ordering, and credential isolation", async () => {
  MockWorker.instances = [];
  MockWorker.holdRuntimeReady = false;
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

  const pluginsResponse = await globalThis.agentZeroRuntime.fetchApi(
    "/api/plugins_list",
    {
      method: "POST",
      body: JSON.stringify({ filter: { builtin: true, custom: false, search: "" } }),
    },
  );
  assert.equal(pluginsResponse.status, 200);
  const pluginList = await pluginsResponse.json();
  assert.deepEqual(
    pluginList.plugins.map(({ name }) => name),
    [
      "_model_config", "_onboarding", "_oauth", "_skills", "_commands", "_memory",
      "_goal", "_chat_compaction", "_whisper_stt",
    ],
  );
  assert.equal(
    pluginList.plugins.find(({ name }) => name === "_oauth").browser_availability,
    "unavailable",
  );
  const customPlugins = await globalThis.agentZeroRuntime.fetchApi("/api/plugins_list", {
    method: "POST",
    body: JSON.stringify({ filter: { builtin: false, custom: true, search: "" } }),
  });
  assert.deepEqual((await customPlugins.json()).plugins, []);
  const pluginConfig = await globalThis.agentZeroRuntime.fetchApi("/api/plugins", {
    method: "POST",
    body: JSON.stringify({
      action: "get_config",
      plugin_name: "_skills",
      project_name: "",
      agent_profile: "",
    }),
  });
  assert.deepEqual(await pluginConfig.json(), {
    ok: true,
    data: { hidden_skills: [] },
    loaded_path: "",
    loaded_project_name: "",
    loaded_agent_profile: "",
  });
  const savedPluginConfig = await globalThis.agentZeroRuntime.fetchApi("/api/plugins", {
    method: "POST",
    body: JSON.stringify({
      action: "save_config",
      plugin_name: "_skills",
      project_name: "",
      agent_profile: "",
      settings: {
        hidden_skills: [{
          name: "Persistent Workspace Files",
          path: "wasm/skills/workspace-files",
        }],
      },
    }),
  });
  assert.equal(savedPluginConfig.status, 200);
  assert.match(
    globalThis.localStorage.getItem(BROWSER_PLUGIN_CONFIG_STORAGE_KEY),
    /workspace-files/,
  );
  const forbiddenPluginAction = await globalThis.agentZeroRuntime.fetchApi("/api/plugins", {
    method: "POST",
    body: JSON.stringify({ action: "install_plugin", plugin_name: "_skills" }),
  });
  assert.equal(forbiddenPluginAction.status, 404);
  assert.equal(
    runtimeWorker.messages.length,
    runtimeMessagesBeforeLocalApis,
    "fixed plugin registry routes must resolve in the main realm",
  );
  assert.equal(
    (await globalThis.agentZeroRuntime.fetchApi("/api/plugins_list")).status,
    405,
  );

  const commandsResponse = await globalThis.agentZeroRuntime.fetchApi(
    "/api/plugins/_commands/commands",
    {
      method: "POST",
      body: JSON.stringify({ action: "list_effective", context_id: "ctx-browser" }),
    },
  );
  assert.equal(commandsResponse.status, 200);
  const commands = await commandsResponse.json();
  assert.deepEqual(
    commands.commands.map((command) => command.name).sort(),
    ["attach", "clear", "copy", "goal", "models", "new", "nudge", "pause", "plugins", "presets", "resume", "status"],
  );
  assert.equal(
    runtimeWorker.messages.length,
    runtimeMessagesBeforeLocalApis,
    "the exact Commands route must resolve before Pyodide",
  );
  const commandsWrongMethod = await globalThis.agentZeroRuntime.fetchApi(
    "/api/plugins/_commands/commands",
  );
  assert.equal(commandsWrongMethod.status, 405);

  const modelConfigResponse = await globalThis.agentZeroRuntime.fetchApi(
    "/api/plugins/_model_config/model_config_get",
    { method: "POST", body: "{}" },
  );
  assert.equal(modelConfigResponse.status, 200);
  const modelConfig = await modelConfigResponse.json();
  assert.equal(modelConfig.config.chat_model.provider, "wasm");
  assert.equal(modelConfig.model_configured, true);
  assert.equal(
    runtimeWorker.messages.length,
    runtimeMessagesBeforeLocalApis,
    "the exact model-config allowlist must resolve before Pyodide",
  );
  const wrongMethod = await globalThis.agentZeroRuntime.fetchApi(
    "/api/plugins/_model_config/model_config_get",
  );
  assert.equal(wrongMethod.status, 405);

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
  runtimeWorker.emitRuntime({
    type: "turn_end",
    context: "ctx-provider",
    turn_id: "turn-provider",
  });
  await Promise.resolve();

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
  formData.append("attachment_manifest", JSON.stringify([
    { name: "sample.bin", relative_path: "folder-a/sample.bin", size: 3 },
    { name: "sample.bin", relative_path: "folder-b/sample.bin", size: 0 },
  ]));
  formData.append(
    "attachments",
    new Blob([new Uint8Array([4, 5, 6])], { type: "application/octet-stream" }),
    "sample.bin",
  );
  formData.append(
    "attachments",
    new Blob([], { type: "application/octet-stream" }),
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
      { name: "attachment_manifest", kind: "text" },
      { name: "attachments", kind: "file" },
      { name: "attachments", kind: "file" },
      { name: "project_context", kind: "text" },
      { name: "goal_context", kind: "text" },
    ],
  );
  assert.deepEqual(JSON.parse(serializedForm.body[1].value), [
    { name: "sample.bin", relative_path: "folder-a/sample.bin", size: 3 },
    { name: "sample.bin", relative_path: "folder-b/sample.bin", size: 0 },
  ]);
  assert.deepEqual(
    serializedForm.body.filter((record) => record.kind === "file").map((record) => ({
      filename: record.filename,
      mimeType: record.mimeType,
      size: record.data.byteLength,
    })),
    [
      { filename: "sample.bin", mimeType: "application/octet-stream", size: 3 },
      { filename: "sample.bin", mimeType: "application/octet-stream", size: 0 },
    ],
  );
  assert.equal(
    serializedForm.body.find((record) => record.name === "project_context").value,
    "null",
  );
  assert.equal(
    serializedForm.body.find((record) => record.name === "goal_context").value,
    "null",
  );

  const noContent = await globalThis.agentZeroRuntime.fetchApi("/api/no-content");
  assert.equal(noContent.status, 204);
  assert.equal(await noContent.text(), "");
});

test("runtime control bridge aggregates queues, transfers state, pauses, and nudges once", async () => {
  MockWorker.instances = [];
  MockWorker.holdRuntimeReady = false;
  globalThis.Worker = MockWorker;
  globalThis.MessageChannel = MockMessageChannel;
  globalThis.localStorage = new MemoryStorage();
  globalThis.location = { origin: "http://127.0.0.1:8766" };
  globalThis.document = { dispatchEvent() {} };
  const liveEvents = [];
  globalThis.dispatchEvent = (event) => {
    liveEvents.push(event);
    return true;
  };
  globalThis.runtimeInfo = { id: "wasm-control-test" };

  await import(`./bridge.js?control=${Date.now()}`);
  await globalThis.agentZeroRuntime.ready;
  const runtimeWorker = MockWorker.instances.find((worker) => worker.kind === "runtime");
  const providerWorker = MockWorker.instances.find((worker) => worker.kind === "provider");
  const socket = globalThis.agentZeroRuntime.getNamespacedClient("/control-test");
  const pushes = [];
  await socket.on("state_push", (envelope) => pushes.push(envelope.data.snapshot));

  const contexts = (ids) => ids.map((id, index) => ({
    id,
    name: id,
    created_at: `2026-07-22T00:00:0${index}+00:00`,
    no: index + 1,
    log_guid: `log-${id}`,
    log_version: 0,
    log_length: 0,
    paused: false,
    last_message: `2026-07-22T00:00:0${index}+00:00`,
    type: "chat",
    running: false,
  }));
  const liveSnapshot = (context, ids = [context]) => ({
    ...emptySnapshot(context),
    context,
    contexts: contexts(ids),
  });
  runtimeWorker.emitRuntime({
    type: "push",
    event: "state_push",
    data: { seq: 1, snapshot: liveSnapshot("chat-a") },
  });
  await Promise.resolve();

  const upload = new FormData();
  upload.append("attachment_manifest", JSON.stringify([
    { name: "proof.txt", relative_path: "folder-a/proof.txt", size: 5 },
    { name: "proof.txt", relative_path: "folder-b/proof.txt", size: 0 },
  ]));
  upload.append("file", new Blob(["proof"], { type: "text/plain" }), "proof.txt");
  upload.append("file", new Blob([], { type: "text/plain" }), "proof.txt");
  const uploadResponse = await globalThis.agentZeroRuntime.fetchApi("/upload", {
    method: "POST",
    body: upload,
  });
  const uploaded = await uploadResponse.json();
  assert.deepEqual(uploaded, { filenames: ["proof.txt", "proof-1.txt"] });

  const postJson = (path, body) => globalThis.agentZeroRuntime.fetchApi(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const createdProject = await postJson("/projects", {
    action: "create",
    project: {
      name: "browser-lab",
      title: "Browser Lab",
      description: "Project description",
      instructions: "Keep this task inside the project boundary.",
      color: "#00f5d4",
      include_agents_md: false,
      selected_preset: "Default",
    },
  });
  assert.equal(createdProject.status, 200);
  assert.equal((await createdProject.json()).data.name, "browser-lab");
  assert.equal((await postJson("/projects", {
    action: "activate",
    context_id: "chat-a",
    name: "browser-lab",
  })).status, 200);
  await postJson("/message_queue_add", {
    context: "chat-a",
    item_id: "first",
    text: "First queued task",
    attachments: uploaded.filenames,
  });
  await postJson("/message_queue_add", {
    context: "chat-a",
    item_id: "second",
    text: "Second queued task",
  });
  assert.deepEqual(
    pushes.at(-1).contexts[0].message_queue.map((item) => item.id),
    ["first", "second"],
  );
  assert.deepEqual(pushes.at(-1).contexts[0].message_queue[0].attachments, [
    "folder-a/proof.txt",
    "folder-b/proof.txt",
  ]);
  assert.equal(pushes.at(-1).contexts[0].message_queue[0].attachment_count, 2);

  const sendsBefore = runtimeWorker.messages.filter(
    (message) => message.type === "api" && message.path === "/api/message_async",
  ).length;
  const sent = await postJson("/message_queue_send", {
    context: "chat-a",
    send_all: true,
  });
  assert.deepEqual(await sent.json(), { ok: true, sent_count: 2 });
  const sends = runtimeWorker.messages.filter(
    (message) => message.type === "api" && message.path === "/api/message_async",
  );
  assert.equal(sends.length, sendsBefore + 1, "send-all must create one aggregated turn");
  const sentRecords = sends.at(-1).body;
  assert.equal(
    sentRecords.find((record) => record.name === "text").value,
    "First queued task\n\n---\n\nSecond queued task",
  );
  assert.match(
    sentRecords.find((record) => record.name === "message_id").value,
    /^[0-9a-f-]{36}$/,
  );
  assert.deepEqual(
    sentRecords.filter((record) => record.kind === "file").map((record) => record.filename),
    ["proof.txt", "proof.txt"],
  );
  assert.deepEqual(
    JSON.parse(sentRecords.find((record) => record.name === "attachment_manifest").value),
    [
      { name: "proof.txt", relative_path: "folder-a/proof.txt", size: 5 },
      { name: "proof.txt", relative_path: "folder-b/proof.txt", size: 0 },
    ],
  );
  assert.deepEqual(
    sentRecords.filter((record) => record.kind === "file").map((record) => record.data.byteLength),
    [5, 0],
  );
  assert.deepEqual(
    JSON.parse(sentRecords.find((record) => record.name === "project_context").value),
    {
      id: JSON.parse(sentRecords.find((record) => record.name === "project_context").value).id,
      name: "browser-lab",
      title: "Browser Lab",
      description: "Project description",
      instructions: "Keep this task inside the project boundary.",
      color: "#00f5d4",
      include_agents_md: false,
      selected_preset: "Default",
    },
  );
  assert.equal(
    sentRecords.find((record) => record.name === "goal_context").value,
    "null",
  );
  await runtimeWorker.requestProvider("{}", { context: "chat-a", turnId: "project-model-turn" });
  assert.equal(providerWorker.lastMessage.type, "request_for_config");
  assert.equal(typeof providerWorker.lastMessage.config.model, "string");
  assert.ok(providerWorker.lastMessage.config.model);
  runtimeWorker.emitRuntime({ type: "turn_end", context: "chat-a", turn_id: "project-model-turn" });
  await Promise.resolve();
  const taskCreated = await postJson("/wasm/tasks", {
    action: "create",
    task: {
      name: "Browser worker task",
      type: "scheduled",
      state: "idle",
      prompt: "Run this independently of the selected chat.",
      schedule: {
        minute: "0",
        hour: "0",
        day: "1",
        month: "1",
        weekday: "*",
        timezone: "UTC",
      },
    },
  });
  assert.equal(taskCreated.status, 200);
  const taskId = (await taskCreated.json()).task.uuid;
  assert.equal(pushes.at(-1).tasks.some((task) => task.uuid === taskId), true);
  const taskRun = await postJson("/wasm/tasks", { action: "run", task_id: taskId });
  const taskRunBody = await taskRun.json();
  assert.equal(taskRunBody.execution.ok, true);
  assert.equal(taskRunBody.execution.task.last_result, "Task completed through the agent Worker.");
  assert.equal(runtimeWorker.messages.some((message) => message.path === "/api/chat_create"), true);
  assert.equal(runtimeWorker.messages.some((message) => message.type === "history_read"), true);
  assert.deepEqual(pushes.at(-1).contexts[0].message_queue, []);

  const compactionSource = [
    { role: "user", content: "Inspect the browser integration and keep every decision." },
    { role: "assistant", content: "The integration is live; preserve the remaining verification work." },
  ];
  runtimeWorker.histories.set("chat-a", structuredClone(compactionSource));
  const compactionBinding = getChatCompactionBinding();
  assert.ok(compactionBinding, "the bridge must register the chat-compaction binding");
  const compactionRuntime = createCompactionRuntime({
    storage: globalThis.localStorage,
    historyAdapter: {
      read: () => compactionBinding.readHistory("chat-a"),
      write: (_contextId, history) => compactionBinding.writeHistory("chat-a", history),
    },
    summarizer: ({ history, signal }) => compactionBinding.summarize({
      contextId: "chat-a",
      history,
      signal,
      presetName: null,
      useChatModel: false,
    }),
  });
  const compactionResult = await compactionBinding.runExclusive(
    "chat-a",
    () => compactionRuntime.compact("chat-a"),
  );
  assert.equal(compactionResult.ok, true);
  assert.deepEqual(runtimeWorker.histories.get("chat-a"), [
    { role: "assistant", content: "provider-ok" },
  ]);
  const compactionProviderRequest = providerWorker.messages
    .filter((message) => message.type === "request_for_config")
    .at(-1);
  assert.match(
    compactionProviderRequest.payload.messages[0].content,
    /Summarize the supplied chat/,
  );
  assert.deepEqual(
    JSON.parse(compactionProviderRequest.payload.messages[1].content),
    compactionSource,
  );
  assert.equal(
    runtimeWorker.messages.some((message) => (
      message.type === "history_write" && message.context === "chat-a"
    )),
    true,
  );

  const createdGoalResponse = await postJson("/plugins/_goal/goal", {
    action: "create",
    context_id: "chat-a",
    objective: "Reach browser Goal parity",
    created_by: "user",
    token_budget: 2048,
  });
  assert.equal(createdGoalResponse.status, 200);
  const createdGoal = (await createdGoalResponse.json()).goal;
  assert.equal(createdGoal.context_id, "chat-a");
  assert.equal(createdGoal.status, "active");
  assert.equal(createdGoal.token_budget, 2048);
  assert.equal(
    liveEvents.some((event) => (
      event.type === "goal:changed"
      && event.detail?.context_id === "chat-a"
      && event.detail?.goal?.objective === "Reach browser Goal parity"
    )),
    true,
  );

  const goalTurn = new FormData();
  goalTurn.append("text", "Continue the active goal");
  goalTurn.append("context", "chat-a");
  goalTurn.append("attachment_manifest", "[]");
  assert.equal((await globalThis.agentZeroRuntime.fetchApi("/api/message_async", {
    method: "POST",
    body: goalTurn,
  })).status, 200);
  const goalTurnRequest = runtimeWorker.messages
    .filter((message) => message.type === "api" && message.path === "/api/message_async")
    .at(-1);
  const transportedGoal = JSON.parse(
    goalTurnRequest.body.find((record) => record.name === "goal_context").value,
  );
  assert.equal(transportedGoal.objective, "Reach browser Goal parity");
  assert.equal(transportedGoal.status, "active");
  assert.equal(transportedGoal.context_id, "chat-a");
  await waitFor(
    () => runtimeWorker.messages.filter((message) => message.type === "nudge_continue").length === 4,
    "active Goal did not receive four bounded autonomous continuations",
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    runtimeWorker.messages.filter((message) => message.type === "goal_sync").length,
    4,
  );
  assert.equal(
    runtimeWorker.messages.filter((message) => message.type === "nudge_continue").length,
    4,
    "the bounded Goal loop must stop after four autonomous continuations",
  );
  assert.equal(
    globalThis.agentZeroRuntime.getStatus().message,
    "Goal continuation paused after four autonomous turns",
  );

  runtimeWorker.emitRuntime({ type: "turn_begin", context: "chat-a", turn_id: "goal-tool-turn" });
  const toolResponsesBefore = runtimeWorker.messages.filter(
    (message) => message.type === "goal_tool_response",
  ).length;
  runtimeWorker.emitRuntime({
    type: "goal_tool_request",
    goal_tool_request_id: 901,
    context: "chat-a",
    turn_id: "goal-tool-turn",
    arguments: "{broken-json",
  });
  await waitFor(
    () => runtimeWorker.messages.filter((message) => message.type === "goal_tool_response").length
      === toolResponsesBefore + 1,
    "malformed Goal tool response was not returned",
  );
  const malformedToolResponse = runtimeWorker.messages
    .filter((message) => message.type === "goal_tool_response")
    .at(-1);
  assert.equal(malformedToolResponse.result.message, "Goal tool arguments are invalid.");
  assert.equal(malformedToolResponse.result.break_loop, false);
  const goalEventsBeforeRead = liveEvents.filter(
    (event) => event.type === "goal:changed",
  ).length;
  assert.equal((await (await postJson("/plugins/_goal/goal", {
    action: "get",
    context_id: "chat-a",
  })).json()).goal.status, "active");
  assert.equal(
    liveEvents.filter((event) => event.type === "goal:changed").length,
    goalEventsBeforeRead,
    "reading a goal must not emit the change event that triggers another read",
  );

  runtimeWorker.emitRuntime({
    type: "goal_tool_request",
    goal_tool_request_id: 902,
    context: "chat-a",
    turn_id: "goal-tool-turn",
    arguments: JSON.stringify({ action: "update", status: "complete", note: "Verified in browser" }),
  });
  await waitFor(
    () => runtimeWorker.messages.some((message) => (
      message.type === "goal_tool_response" && message.goal_tool_request_id === 902
    )),
    "owned Goal tool response was not returned",
  );
  const completedGoal = (await (await postJson("/plugins/_goal/goal", {
    action: "get",
    context_id: "chat-a",
  })).json()).goal;
  assert.equal(completedGoal.status, "complete");
  assert.equal(completedGoal.note, "Verified in browser");
  runtimeWorker.emitRuntime({ type: "turn_end", context: "chat-a", turn_id: "goal-tool-turn" });
  await Promise.resolve();

  const goalCommandResponse = await postJson("/plugins/_commands/commands", {
    action: "resolve",
    path: "builtin://commands/goal",
    slash_text: "/goal edit Preserve this goal through transfer",
    project_name: "",
    context_id: "chat-a",
  });
  assert.equal(goalCommandResponse.status, 200);
  const goalCommand = await goalCommandResponse.json();
  assert.equal(goalCommand.resolution.command.name, "goal");
  assert.equal(
    goalCommand.resolution.result.effects.some((effect) => effect.type === "goal_changed"),
    true,
  );
  const goalEventsBeforePause = liveEvents.filter(
    (event) => event.type === "goal:changed",
  ).length;
  const pausedGoalResponse = await postJson("/plugins/_goal/goal", {
    action: "pause",
    context_id: "chat-a",
  });
  assert.equal((await pausedGoalResponse.json()).goal.status, "paused");
  assert.equal(
    liveEvents.filter((event) => event.type === "goal:changed").length,
    goalEventsBeforePause + 1,
    "mutating a goal must continue to publish one change event",
  );

  await postJson("/message_queue_add", {
    context: "chat-a",
    item_id: "retry-item",
    text: "Keep me if the worker rejects",
  });
  runtimeWorker.failNextApiPath = "/api/message_async";
  const rejectedSend = await postJson("/message_queue_send", {
    context: "chat-a",
    item_id: "retry-item",
  });
  assert.equal(rejectedSend.status, 409);
  assert.equal(pushes.at(-1).contexts[0].message_queue[0].id, "retry-item");
  await postJson("/message_queue_remove", {
    context: "chat-a",
    item_id: "retry-item",
  });

  await postJson("/message_queue_add", {
    context: "chat-a",
    item_id: "transfer-item",
    text: "Transfer this queued task",
  });
  const exportedResponse = await postJson("/chat_export", { ctxid: "chat-a" });
  assert.equal(exportedResponse.status, 200);
  const exported = await exportedResponse.json();
  assert.equal(exported.ctxid, "chat-a");
  const transfer = JSON.parse(exported.content);
  assert.deepEqual(Object.keys(transfer).sort(), [
    "chat", "format", "goal", "message_queue", "skills", "version",
  ]);
  assert.equal(transfer.skills.version, 1);
  assert.equal(transfer.message_queue.version, 1);
  assert.equal(transfer.message_queue.queue[0].text, "Transfer this queued task");
  assert.equal(transfer.goal.version, 1);
  assert.equal(transfer.goal.goal.objective, "Preserve this goal through transfer");
  assert.equal(transfer.goal.goal.status, "paused");

  const loadedResponse = await postJson("/chat_load", { chats: [exported.content] });
  assert.equal(loadedResponse.status, 200);
  assert.deepEqual((await loadedResponse.json()).ctxids, ["imported-1"]);
  runtimeWorker.emitRuntime({
    type: "push",
    event: "state_push",
    data: { seq: 2, snapshot: liveSnapshot("imported-1", ["chat-a", "imported-1"]) },
  });
  await Promise.resolve();
  assert.equal(
    pushes.at(-1).contexts.find((context) => context.id === "imported-1")
      .message_queue[0].text,
    "Transfer this queued task",
  );
  const importedGoal = (await (await postJson("/plugins/_goal/goal", {
    action: "get",
    context_id: "imported-1",
  })).json()).goal;
  assert.equal(importedGoal.context_id, "imported-1");
  assert.equal(importedGoal.objective, "Preserve this goal through transfer");
  assert.equal(importedGoal.status, "paused");
  assert.equal((await postJson("/api/chat_reset", { context: "imported-1" })).status, 200);
  assert.equal((await (await postJson("/plugins/_goal/goal", {
    action: "get",
    context_id: "imported-1",
  })).json()).goal, null);

  runtimeWorker.emitRuntime({ type: "turn_begin", context: "chat-a", turn_id: "pause-turn" });
  providerWorker.holdProviderRequests = true;
  let pausedSettled = false;
  const pausedProvider = runtimeWorker
    .requestProvider({}, { context: "chat-a", turnId: "pause-turn" })
    .then((result) => {
      pausedSettled = true;
      return result;
    });
  await waitFor(() => providerWorker.heldProviderRequest, "provider request was not held");
  assert.equal((await postJson("/pause", { context: "chat-a", paused: true })).status, 200);
  const snapshotsBeforePauseHandshake = runtimeWorker.messages.filter(
    (message) => message.type === "state" && message.action === "snapshot",
  ).length;
  const pauseHandshake = await socket.request("state_request", {
    context: "chat-a",
    log_from: 0,
    notifications_from: 0,
    timezone: "UTC",
  }, { timeoutMs: 5 });
  assert.equal(pauseHandshake.results[0].ok, true);
  assert.equal(
    runtimeWorker.messages.filter(
      (message) => message.type === "state" && message.action === "snapshot",
    ).length,
    snapshotsBeforePauseHandshake,
    "active turns must use the cached snapshot instead of the blocked Worker lane",
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    pushes.at(-1).contexts.find((context) => context.id === "chat-a").paused,
    true,
  );
  providerWorker.releaseProviderRequest();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pausedSettled, false, "pause must hold the provider continuation");
  assert.equal((await postJson("/pause", { context: "chat-a", paused: false })).status, 200);
  assert.equal((await pausedProvider).choices[0].message.content, "delayed-provider-ok");
  runtimeWorker.emitRuntime({ type: "turn_end", context: "chat-a", turn_id: "pause-turn" });
  await Promise.resolve();

  runtimeWorker.emitRuntime({ type: "turn_begin", context: "chat-a", turn_id: "old-turn" });
  const nudgeContinuationsBeforeManualNudge = runtimeWorker.messages.filter(
    (message) => message.type === "nudge_continue",
  ).length;
  providerWorker.holdProviderRequests = true;
  const oldProvider = runtimeWorker.requestProvider(
    {},
    { context: "chat-a", turnId: "old-turn" },
  );
  await waitFor(() => providerWorker.heldProviderRequest, "old provider request was not held");
  const nudged = await postJson("/nudge", { ctxid: "chat-a", turn_id: "old-turn" });
  assert.deepEqual(await nudged.json(), {
    message: "Process reset, agent nudged.",
    ctxid: "chat-a",
  });
  assert.equal((await postJson("/nudge", { ctxid: "chat-a" })).status, 200);
  await assert.rejects(oldProvider, /nudged|inactive turn/);
  await socket.request("state_request", {
    context: "chat-a",
    log_from: 0,
    notifications_from: 0,
    timezone: "UTC",
  }, { timeoutMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    pushes.at(-1).contexts.find((context) => context.id === "chat-a").running,
    false,
  );
  providerWorker.releaseProviderRequest();
  runtimeWorker.emitRuntime({ type: "turn_end", context: "chat-a", turn_id: "old-turn" });
  await waitFor(
    () => runtimeWorker.messages.filter((message) => message.type === "nudge_continue").length
      === nudgeContinuationsBeforeManualNudge + 1,
    "nudge continuation was not scheduled",
  );
  assert.equal(
    runtimeWorker.messages.filter((message) => message.type === "nudge_continue").length,
    nudgeContinuationsBeforeManualNudge + 1,
  );
  assert.notEqual(globalThis.agentZeroRuntime.getStatus().message, "Runtime error");

  runtimeWorker.emitRuntime({
    type: "status",
    message: "A & B <literal text>",
    state: "ready",
  });
  await Promise.resolve();
  assert.equal(globalThis.agentZeroRuntime.getStatus().message, "A & B <literal text>");
});

test("multi-chat queue import rolls every worker chat back after a later queue failure", async () => {
  MockWorker.instances = [];
  MockWorker.holdRuntimeReady = false;
  globalThis.Worker = MockWorker;
  globalThis.MessageChannel = MockMessageChannel;
  globalThis.localStorage = new MemoryStorage();
  globalThis.localStorage.setItem(
    "agent-zero-wasm:runtime-control:v1",
    JSON.stringify({
      version: 1,
      contexts: Array.from({ length: 255 }, (_, index) => ({
        id: `existing-${index}`,
        next_seq: 1,
        queue: [],
      })),
    }),
  );
  globalThis.location = { origin: "http://127.0.0.1:8766" };
  globalThis.document = { dispatchEvent() {} };
  globalThis.dispatchEvent = () => true;
  globalThis.runtimeInfo = { id: "wasm-transfer-rollback-test" };

  await import(`./bridge.js?rollback=${Date.now()}`);
  await globalThis.agentZeroRuntime.ready;
  const runtimeWorker = MockWorker.instances.find((worker) => worker.kind === "runtime");
  const transfer = (id) => JSON.stringify({
    format: "agent-zero-wasm-chat",
    version: 1,
    chat: {
      id,
      name: id,
      created_at: "2026-07-22T00:00:00+00:00",
      last_message: "2026-07-22T00:00:00+00:00",
      messages: [],
    },
    skills: { version: 1, active: [], hidden: [] },
    message_queue: {
      version: 1,
      context: id,
      next_seq: 2,
      queue: [{ id: `queue-${id}`, seq: 1, text: id, attachments: [] }],
    },
  });

  runtimeWorker.chatLoadResult = { ctxids: ["partial-import"] };
  const partialResponse = await globalThis.agentZeroRuntime.fetchApi("/chat_load", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chats: [transfer("partial-a"), transfer("partial-b")] }),
  });
  assert.equal(partialResponse.status, 500);
  assert.deepEqual(
    runtimeWorker.messages
      .filter((message) => message.type === "api" && message.path === "/api/chat_remove")
      .map((message) => JSON.parse(message.body).context),
    ["partial-import"],
  );
  runtimeWorker.chatLoadResult = null;
  const removesBeforeQueueFailure = runtimeWorker.messages.filter(
    (message) => message.type === "api" && message.path === "/api/chat_remove",
  ).length;

  const response = await globalThis.agentZeroRuntime.fetchApi("/chat_load", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chats: [transfer("source-a"), transfer("source-b")] }),
  });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /Too many chat contexts/);
  assert.deepEqual(
    runtimeWorker.messages
      .filter((message) => message.type === "api" && message.path === "/api/chat_remove")
      .slice(removesBeforeQueueFailure)
      .map((message) => JSON.parse(message.body).context)
      .sort(),
    ["imported-1", "imported-2"],
  );
  const persisted = JSON.parse(
    globalThis.localStorage.getItem("agent-zero-wasm:runtime-control:v1"),
  );
  assert.equal(persisted.contexts.length, 255);
  assert.equal(
    persisted.contexts.some((context) => context.id.startsWith("imported-")),
    false,
  );
});

test("fixed plugin routes answer before Pyodide reports ready", async () => {
  MockWorker.instances = [];
  MockWorker.holdRuntimeReady = true;
  globalThis.Worker = MockWorker;
  globalThis.MessageChannel = MockMessageChannel;
  globalThis.localStorage = new MemoryStorage();
  globalThis.location = { origin: "http://127.0.0.1:8766" };
  globalThis.document = { dispatchEvent() {} };
  globalThis.dispatchEvent = () => true;
  globalThis.runtimeInfo = { id: "wasm-plugin-preinit-test" };

  await import(`./bridge.js?plugin-preinit=${Date.now()}`);
  const runtime = globalThis.agentZeroRuntime;
  const runtimeWorker = MockWorker.instances.find((worker) => worker.kind === "runtime");
  assert.equal(runtimeWorker.readySent, false);

  const response = await runtime.fetchApi("/api/plugins_list", {
    method: "POST",
    body: JSON.stringify({ filter: { builtin: true, custom: false, search: "oauth" } }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).plugins.map(({ name }) => name), ["_oauth"]);
  assert.equal(runtimeWorker.readySent, false, "registry response must not wait for Pyodide");
  assert.equal(
    runtimeWorker.messages.some((message) => message.type === "api"),
    false,
    "registry response must not cross the runtime Worker port",
  );

  MockWorker.holdRuntimeReady = false;
  runtimeWorker.maybeReady();
  await runtime.ready;
});
