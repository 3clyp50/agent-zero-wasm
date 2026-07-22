import {
  DEFAULT_RUNTIME_CONFIG,
  browserProviderCapability,
  deriveChatCompletionsEndpoint,
  normalizeProviderConfig,
  runtimeSelectionFromPlan,
  validateProviderEndpoint,
} from "./runtime-config.js";
import { createModelConfigApi } from "../plugins/_model_config/wasm/api.js";
import { createCommandsApi } from "../plugins/_commands/wasm/api.js";
import pluginRegistry from "./plugin-registry.json" with { type: "json" };
import { createBrowserPluginApi } from "./plugin-api.js";
import {
  RuntimeControlError,
  RuntimeControlPlane,
  validateRuntimeControlEnvelope,
  validateRuntimeControlRequest,
} from "./runtime-control.js";
import {
  escapeHtml,
  sanitizeApiResult,
  sanitizeSnapshot,
  trustedApiResponse,
} from "./worker-output.js";
import { assertWorkerMessageBudget } from "./message-budget.js";
import { historyMutationLock } from "./history-lock.js";
import { registerChatCompactionBinding } from "../plugins/_chat_compaction/wasm/browser-api.js";
import { projectsApi } from "./ports/projects/runtime.js";
import { TASK_ENDPOINT, tasksApi } from "./ports/tasks/runtime.js";
import {
  GOAL_COMMAND_DESCRIPTOR,
  GOAL_ENDPOINT,
  activeGoalContinuation,
  createGoalApi,
  dispatchGoalCommand,
  dispatchGoalTool,
} from "../plugins/_goal/wasm/runtime.js";

(function initializeAgentZeroWorkerRuntime() {
  "use strict";

  const worker = new Worker("/wasm/worker.js", { type: "module" });
  const providerWorker = new Worker("/wasm/provider-worker.js", { type: "module" });
  const sendToWorker = worker.postMessage.bind(worker);
  const sendToProvider = providerWorker.postMessage.bind(providerWorker);
  const runtimeChannel = new MessageChannel();
  const runtimeRelayPort = runtimeChannel.port1;
  const sendToRuntime = runtimeRelayPort.postMessage.bind(runtimeRelayPort);
  const providerChannel = new MessageChannel();
  const providerRelayPort = providerChannel.port1;
  const sendProviderResponse = providerRelayPort.postMessage.bind(providerRelayPort);
  const pending = new Map();
  const providerPending = new Map();
  const socketClients = new Map();
  const allSocketClients = new Set();
  const statusListeners = new Set();
  const pendingNudges = new Map();
  const turnCompletions = new Map();
  let requestId = 0;
  let providerRequestId = 0;
  let workerReadyResolve;
  let workerReadyReject;
  let providerReadyResolve;
  let providerReadyReject;
  let configurationQueue = Promise.resolve();
  let status = { message: "Starting WebAssembly runtime…", state: "loading" };
  let workerEpoch = globalThis.runtimeInfo?.id || "wasm";
  let latestSnapshot = null;
  let controlStorage = null;
  try {
    controlStorage = globalThis.localStorage;
  } catch (_error) {
    // Runtime control remains session-only when browser storage is disabled.
  }
  const runtimeControl = new RuntimeControlPlane({ storage: controlStorage });

  const CONTROL_ENDPOINTS = new Set([
    "pause",
    "nudge",
    "message_queue_add",
    "message_queue_remove",
    "message_queue_send",
    "upload",
  ]);
  const CHAT_TRANSFER_FORMAT = "agent-zero-wasm-chat";
  const CHAT_TRANSFER_VERSION = 1;
  const MAX_CHAT_TRANSFER_BYTES = 4 * 1024 * 1024;
  const SAFE_CONTEXT_ID = /^[A-Za-z0-9_-]{1,128}$/;
  const transferEncoder = new TextEncoder();

  const workerReady = new Promise((resolve, reject) => {
    workerReadyResolve = resolve;
    workerReadyReject = reject;
  });
  const providerReady = new Promise((resolve, reject) => {
    providerReadyResolve = resolve;
    providerReadyReject = reject;
  });

  function storedConfig() {
    try {
      const storedEndpoint =
        localStorage.getItem("a0-wasm-endpoint") || DEFAULT_RUNTIME_CONFIG.endpoint;
      let endpoint = DEFAULT_RUNTIME_CONFIG.endpoint;
      try {
        endpoint = validateProviderEndpoint(storedEndpoint);
      } catch (_error) {
        localStorage.removeItem("a0-wasm-endpoint");
      }
      return {
        endpoint,
        model: localStorage.getItem("a0-wasm-model") || DEFAULT_RUNTIME_CONFIG.model,
        maxTurns: DEFAULT_RUNTIME_CONFIG.maxTurns,
      };
    } catch (_error) {
      return { ...DEFAULT_RUNTIME_CONFIG };
    }
  }

  let config = storedConfig();

  function setStatus(message, state = "loading") {
    status = { message: String(message || ""), state };
    for (const listener of statusListeners) listener({ ...status });
    globalThis.dispatchEvent(
      new CustomEvent("wasm-runtime-status", { detail: { ...status } }),
    );
  }

  function callWorker(type, payload = {}, transfer = [], options = {}) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      let timeoutId;
      let abortListener;
      const cleanup = () => {
        pending.delete(id);
        if (timeoutId) clearTimeout(timeoutId);
        if (abortListener && options.signal) {
          options.signal.removeEventListener("abort", abortListener);
        }
      };
      const settle = (callback) => (value) => {
        cleanup();
        callback(value);
      };
      pending.set(id, {
        resolve: settle(resolve),
        reject: settle(reject),
      });

      const timeoutMs = Number(options.timeoutMs || 0);
      if (timeoutMs > 0) {
        timeoutId = setTimeout(
          () => pending.get(id)?.reject(new Error("Request timeout")),
          timeoutMs,
        );
      }
      if (options.signal) {
        abortListener = () => {
          pending
            .get(id)
            ?.reject(new DOMException("The operation was aborted", "AbortError"));
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }
      sendToRuntime({ id, type, ...payload }, transfer);
    });
  }

  function callProvider(type, payload = {}, options = {}) {
    const id = ++providerRequestId;
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException("The operation was aborted", "AbortError"));
        return;
      }
      const timeoutMs = Math.min(60_000, Math.max(10, Number(options.timeoutMs || 15_000)));
      const timeoutId = setTimeout(() => {
        const request = providerPending.get(id);
        if (!request) return;
        providerPending.delete(id);
        options.signal?.removeEventListener("abort", abortListener);
        reject(new Error("Provider Worker request timed out"));
      }, timeoutMs);
      const abortListener = () => {
        const request = providerPending.get(id);
        if (!request) return;
        providerPending.delete(id);
        clearTimeout(timeoutId);
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const settle = (callback) => (value) => {
        clearTimeout(timeoutId);
        options.signal?.removeEventListener("abort", abortListener);
        providerPending.delete(id);
        callback(value);
      };
      providerPending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      options.signal?.addEventListener("abort", abortListener, { once: true });
      sendToProvider({ id, type, ...payload });
    });
  }

  function turnCompletion(context) {
    return turnCompletions.get(String(context || "")) || null;
  }

  function waitForTurnCompletion(context, timeoutMs = 10 * 60_000) {
    const completion = turnCompletion(context);
    if (!completion) throw new Error("Worker did not publish an owned turn");
    let timeout;
    return Promise.race([
      completion.promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Agent turn exceeded its browser lock budget")), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timeout));
  }

  function lockedWorkerTurn(contextKey, operation) {
    let acceptedResolve;
    let acceptedReject;
    let acceptedSettled = false;
    const accepted = new Promise((resolve, reject) => {
      acceptedResolve = resolve;
      acceptedReject = reject;
    });
    historyMutationLock.run(contextKey, async () => {
      try {
        const result = await operation();
        const failed = Number(result?.status || 200) >= 400;
        const context = String(
          result?.body?.context || result?.context || result?.ctxid || contextKey,
        );
        acceptedSettled = true;
        acceptedResolve(result);
        if (!failed) await waitForTurnCompletion(context);
      } catch (error) {
        if (!acceptedSettled) {
          acceptedSettled = true;
          acceptedReject(error);
        }
        throw error;
      }
    }).catch((error) => {
      if (!acceptedSettled) acceptedReject(error);
      else setStatus(error instanceof Error ? error.message : "Chat history mutation failed", "error");
    });
    return accepted;
  }

  function enqueueConfiguration(operation) {
    const queued = configurationQueue.then(operation, operation);
    configurationQueue = queued.catch(() => {});
    return queued;
  }

  async function applyRuntimePlan(plan) {
    return enqueueConfiguration(async () => {
      await Promise.all([workerReady, providerReady]);
      const previous = { ...config };
      const selection = runtimeSelectionFromPlan(plan);
      setStatus("Applying model preset…");
      try {
        await callWorker("configure", { config: selection.publicConfig });
        await callProvider("configure", { config: selection.providerConfig });
      } catch (error) {
        try {
          await callWorker("configure", { config: previous });
          await callProvider("configure", {
            config: { ...previous, provider: previous.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint ? "wasm" : "other" },
          });
        } catch (_rollbackError) {
          setStatus("Runtime model rollback failed", "error");
        }
        throw error;
      }
      config = selection.publicConfig;
      try {
        localStorage.setItem("a0-wasm-endpoint", config.endpoint);
        localStorage.setItem("a0-wasm-model", config.model);
      } catch (_error) {}
      setStatus(config.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint ? "WebAssembly · offline demo" : "WebAssembly · provider ready", "ready");
      document.dispatchEvent(new CustomEvent("model-setup-changed"));
      return { ...config };
    });
  }

  const modelConfigApi = createModelConfigApi({
    storage: globalThis.localStorage,
    callProvider,
    providerCapability: browserProviderCapability,
    applyRuntimePlan,
  });
  const modelConfigEndpoints = new Set([
    "plugins/_model_config/model_config_get",
    "plugins/_model_config/model_presets",
    "plugins/_model_config/model_search",
    "plugins/_model_config/api_keys",
    "plugins/_model_config/model_override",
    "plugins/_model_config/model_config_set",
  ]);
  const goalApi = createGoalApi({ storage: globalThis.localStorage });
  const goalStore = goalApi.store;
  const commandsApi = createCommandsApi({
    storage: globalThis.localStorage,
    extraBuiltins: [GOAL_COMMAND_DESCRIPTOR],
    resolveBuiltin: (name, payload) => (
      name === "goal" ? dispatchGoalCommand(goalStore, payload) : null
    ),
  });
  const commandsEndpoint = "plugins/_commands/commands";
  const browserPluginApi = createBrowserPluginApi(pluginRegistry, {
    storage: globalThis.localStorage,
  });
  const browserPluginEndpoints = new Set(["plugins_list", "plugins"]);
  const goalContinuationCounts = new Map();

  function publishGoalChange(contextId) {
    const goal = contextId ? goalStore.get(contextId) : null;
    if (typeof globalThis.CustomEvent === "function") {
      globalThis.dispatchEvent?.(new CustomEvent("goal:changed", {
        detail: { context_id: contextId, goal },
      }));
    }
    return goal;
  }

  function snapshotForWebUI(snapshot) {
    const output = sanitizeSnapshot(runtimeControl.overlaySnapshot(snapshot));
    output.tasks = tasksApi.store.list();
    return output;
  }

  async function activeProject(contextId) {
    if (!contextId) return null;
    const result = await projectsApi.active(contextId);
    return result.ok ? result.data : null;
  }

  async function withActiveProjectRecords(records) {
    const clean = records.filter((item) => !["project_context", "goal_context"].includes(item?.name));
    const context = serializedContext(clean);
    const project = await activeProject(context);
    clean.push({
      name: "project_context",
      kind: "text",
      value: JSON.stringify(project),
    });
    clean.push({
      name: "goal_context",
      kind: "text",
      value: JSON.stringify(context ? goalStore.get(context) : null),
    });
    return clean;
  }

  async function requestProviderForContext(data) {
    const project = await activeProject(String(data.context || ""));
    if (!project?.selected_preset) {
      return callProvider("request", { payload: data.payload });
    }
    const plan = modelConfigApi.runtimeMap.executionPlan({
      context_id: String(data.context || ""),
      chat_override: { preset_name: project.selected_preset },
    });
    const slot = plan.slots.main;
    if (!slot?.executable) throw new Error(slot?.error || "Project model preset is unavailable");
    return callProvider("request_for_config", {
      config: {
        endpoint: deriveChatCompletionsEndpoint(slot.provider, slot.api_base || ""),
        model: slot.model,
        maxTurns: DEFAULT_RUNTIME_CONFIG.maxTurns,
        provider: slot.provider,
      },
      payload: data.payload,
    });
  }

  function compactionHistory(value) {
    if (!Array.isArray(value)) throw new Error("Chat history is invalid");
    return value.map((message) => {
      const role = String(message?.role || "");
      const content = typeof message?.content === "string" ? message.content : "";
      if (role === "assistant" && Array.isArray(message.tool_calls)) {
        return {
          role,
          content,
          tool_calls: message.tool_calls.map((call) => {
            const rawArguments = call?.function?.arguments;
            let args = rawArguments;
            if (typeof rawArguments === "string") {
              try { args = JSON.parse(rawArguments); } catch (_error) { args = rawArguments; }
            }
            return {
              id: String(call?.id || ""),
              name: String(call?.function?.name || ""),
              arguments: args,
            };
          }),
        };
      }
      if (role === "tool") {
        return { role, content, tool_call_id: String(message.tool_call_id || "") };
      }
      return { role, content };
    });
  }

  function runtimeHistory(value) {
    if (!Array.isArray(value)) throw new Error("Compacted chat history is invalid");
    const names = new Map();
    for (const message of value) {
      for (const call of message?.tool_calls || []) names.set(String(call.id || ""), String(call.name || "tool"));
    }
    return value.map((message) => {
      if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
        return {
          role: "assistant",
          content: message.content,
          tool_calls: message.tool_calls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: typeof call.arguments === "string"
                ? call.arguments
                : JSON.stringify(call.arguments),
            },
          })),
        };
      }
      if (message.role === "tool") {
        return {
          role: "tool",
          content: message.content,
          tool_call_id: message.tool_call_id,
          name: names.get(String(message.tool_call_id || "")) || "tool",
        };
      }
      if (!new Set(["user", "assistant"]).has(message.role)) {
        throw new Error("Browser chat history contains an unsupported role");
      }
      return { role: message.role, content: message.content };
    });
  }

  async function summarizeHistory({ contextId, history, signal, presetName, useChatModel }) {
    const plan = modelConfigApi.runtimeMap.executionPlan({
      context_id: contextId,
      ...(presetName ? { chat_override: { preset_name: presetName } } : {}),
    });
    const slot = useChatModel ? plan.slots.main : plan.slots.utility;
    if (!slot?.executable) throw new Error(slot?.error || "Selected compaction model is unavailable");
    const transcript = JSON.stringify(history);
    if (transferEncoder.encode(transcript).byteLength > 900_000) {
      throw new Error("Chat history is too large for the selected model request");
    }
    const providerConfig = {
      endpoint: deriveChatCompletionsEndpoint(slot.provider, slot.api_base || ""),
      model: slot.model,
      maxTurns: DEFAULT_RUNTIME_CONFIG.maxTurns,
      provider: slot.provider,
    };
    const response = await callProvider("request_for_config", {
      config: providerConfig,
      payload: {
        model: slot.model,
        messages: [
          {
            role: "system",
            content: "Summarize the supplied chat into one concise continuation record. Preserve decisions, facts, files, tool results, unresolved work, and next steps. Return only the summary.",
          },
          { role: "user", content: transcript },
        ],
        tool_choice: "none",
      },
    }, { timeoutMs: 60_000, signal });
    const content = response?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("Compaction model returned no summary");
    return content.trim();
  }

  registerChatCompactionBinding({
    getContextId: () => globalThis.getContext?.() || "",
    async readHistory(contextId) {
      const result = await callWorker("history_read", { context: contextId });
      return compactionHistory(result.history);
    },
    async writeHistory(contextId, history) {
      const result = await callWorker("history_write", {
        context: contextId,
        history: runtimeHistory(history),
      });
      return compactionHistory(result.history);
    },
    summarize: summarizeHistory,
    runExclusive: (contextId, operation, options) => (
      historyMutationLock.run(contextId, operation, options)
    ),
  });

  function jsonInput(body) {
    if (body == null || body === "") return {};
    if (typeof body !== "string") return null;
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch (_error) {
      return null;
    }
  }

  function jsonApiResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function exactKeys(value, keys) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const actual = Object.keys(value).sort();
    const expected = [...keys].sort();
    return actual.length === expected.length
      && actual.every((key, index) => key === expected[index]);
  }

  function controlErrorResponse(error) {
    const statusCode = error instanceof RuntimeControlError ? error.status : 400;
    return jsonApiResponse(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      statusCode,
    );
  }

  function boundedPlainText(value, maxLength = 10_000) {
    return String(value == null ? "" : value).slice(0, maxLength);
  }

  function knownContext(context) {
    return Boolean(
      context
      && latestSnapshot?.contexts?.some((candidate) => candidate.id === context),
    );
  }

  function requireKnownContext(context) {
    if (!knownContext(context)) {
      throw new RuntimeControlError(`Chat ${context} not found`, 404);
    }
  }

  function publishControlSnapshot() {
    if (!latestSnapshot) return;
    const snapshot = snapshotForWebUI(latestSnapshot);
    for (const client of allSocketClients) {
      client.deliver("state_push", { runtime_epoch: workerEpoch, snapshot });
    }
  }

  function safeAttachmentPath(value, filename) {
    const path = String(value || "").trim();
    const segments = path.split("/");
    if (
      !path || path.startsWith("/") || path.startsWith("\\")
      || /^[A-Za-z]:[\\/]/.test(path) || path.includes("\\")
      || /[\u0000-\u001f\u007f]/.test(path)
      || transferEncoder.encode(path).byteLength > 1024
      || segments.length > 32
      || segments.some((segment) => (
        !segment || segment === "." || segment === ".."
        || transferEncoder.encode(segment).byteLength > 240
      ))
      || segments.at(-1) !== filename
    ) throw new RuntimeControlError("Attachment manifest path is invalid");
    return segments.join("/");
  }

  function attachmentManifest(records, fileName) {
    const files = records.filter((item) => item?.kind === "file" && item?.name === fileName);
    if (!files.length) return [];
    const fields = records.filter((item) => item?.kind === "text" && item?.name === "attachment_manifest");
    if (fields.length !== 1 || typeof fields[0].value !== "string" || transferEncoder.encode(fields[0].value).byteLength > 64 * 1024) {
      throw new RuntimeControlError("Attachment manifest is required");
    }
    let parsed;
    try { parsed = JSON.parse(fields[0].value); } catch (_error) {
      throw new RuntimeControlError("Attachment manifest is invalid");
    }
    if (!Array.isArray(parsed) || parsed.length !== files.length || parsed.length > 32) {
      throw new RuntimeControlError("Attachment manifest does not match its files");
    }
    return parsed.map((item, index) => {
      if (!exactKeys(item, ["name", "relative_path", "size"])) {
        throw new RuntimeControlError("Attachment manifest fields are invalid");
      }
      const filename = String(files[index].filename || "");
      const size = Number(item.size);
      const byteLength = files[index].data?.byteLength;
      if (
        item.name !== filename || !Number.isSafeInteger(size) || size < 0
        || size !== byteLength
      ) throw new RuntimeControlError("Attachment manifest does not match its files");
      return {
        name: filename,
        relative_path: safeAttachmentPath(item.relative_path, filename),
        size,
      };
    });
  }

  async function stageQueueUploads(request) {
    if (String(request.method || "GET").toUpperCase() !== "POST") {
      throw new RuntimeControlError("Method not allowed", 405);
    }
    if (!(request.body instanceof FormData)) {
      throw new RuntimeControlError("Upload requires multipart form data");
    }
    const records = [];
    for (const [name, value] of request.body.entries()) {
      if (name === "attachment_manifest" && typeof value === "string") {
        records.push({ name, kind: "text", value });
        continue;
      }
      if (name !== "file" || typeof value === "string" || typeof value.arrayBuffer !== "function") {
        throw new RuntimeControlError("Upload accepts only file fields");
      }
      records.push({
        name,
        kind: "file",
        filename: value.name,
        mimeType: value.type,
        data: new Uint8Array(await value.arrayBuffer()),
      });
    }
    const manifest = attachmentManifest(records, "file");
    const files = records.filter((item) => item.kind === "file");
    return runtimeControl.stageUploads(files.map((record, index) => ({
      ...record,
      relativePath: manifest[index].relative_path,
    })));
  }

  function queuedMessageRecords(reservation) {
    const items = [...reservation.items].sort((left, right) => left.seq - right.seq);
    const message = items
      .map((item) => item.text)
      .filter(Boolean)
      .join("\n\n---\n\n");
    const attachments = items.flatMap((item) => item.attachments);
    const records = [
      { name: "text", kind: "text", value: message },
      { name: "context", kind: "text", value: reservation.context },
      { name: "message_id", kind: "text", value: crypto.randomUUID() },
    ];
    const uploads = runtimeControl.uploadRecords(attachments);
    records.push({
      name: "attachment_manifest",
      kind: "text",
      value: JSON.stringify(uploads.map((upload) => ({
        name: upload.filename,
        relative_path: upload.relativePath,
        size: upload.data.byteLength,
      }))),
    });
    for (const upload of uploads) {
      records.push({
        name: "attachments",
        kind: "file",
        filename: upload.filename,
        mimeType: upload.mimeType,
        data: upload.data,
      });
    }
    return records;
  }

  async function sendQueuedMessages(input) {
    requireKnownContext(input.context);
    if (!runtimeControl.queue(input.context).length) {
      return { ok: true, message: "Queue empty" };
    }
    const reservation = runtimeControl.reserveQueue({
      context: input.context,
      item_id: input.item_id || "",
      send_all: input.send_all === true,
    });
    try {
      goalContinuationCounts.set(input.context, 0);
      const records = await withActiveProjectRecords(queuedMessageRecords(reservation));
      const result = await lockedWorkerTurn(input.context, () => callWorker("api", {
          path: "/api/message_async",
          method: "POST",
          headers: { "content-type": "multipart/form-data" },
          body: records,
          bodyType: "form-data",
        }));
      if (Number(result?.status || 500) >= 400) {
        throw new RuntimeControlError(
          String(result?.body?.error || "Queued message was not accepted"),
          Number(result?.status || 500),
        );
      }
      runtimeControl.commitQueue(reservation.token);
    } catch (error) {
      runtimeControl.rollbackQueue(reservation.token);
      throw error;
    }
    return input.send_all
      ? { ok: true, sent_count: reservation.items.length }
      : { ok: true, sent_item_id: reservation.items[0].id };
  }

  async function handleControlEndpoint(endpoint, request) {
    try {
      await initialized;
      if (endpoint === "upload") {
        return jsonApiResponse({ filenames: await stageQueueUploads(request) });
      }
      if (String(request.method || "GET").toUpperCase() !== "POST") {
        throw new RuntimeControlError("Method not allowed", 405);
      }
      const body = jsonInput(request.body);
      if (!body) throw new RuntimeControlError("Invalid JSON body");
      const input = validateRuntimeControlRequest(`/${endpoint}`, body);
      let result;
      if (endpoint === "pause") {
        result = runtimeControl.pause(input.context, input.paused);
      } else if (endpoint === "nudge") {
        const nudged = runtimeControl.nudge(input.context, input.turn_id || "");
        if (nudged.continuation_queued) {
          pendingNudges.set(nudged.turn_id, { context: nudged.context });
        }
        result = {
          message: "Process reset, agent nudged.",
          ctxid: nudged.context,
        };
      } else if (endpoint === "message_queue_add") {
        requireKnownContext(input.context);
        try {
          if (input.attachments.length) runtimeControl.uploadRecords(input.attachments);
          result = runtimeControl.queueAdd(input);
        } catch (error) {
          runtimeControl.releaseUnreferencedUploads(input.attachments);
          throw error;
        }
      } else if (endpoint === "message_queue_remove") {
        requireKnownContext(input.context);
        result = runtimeControl.queueRemove(input);
      } else if (endpoint === "message_queue_send") {
        result = await sendQueuedMessages(input);
      }
      publishControlSnapshot();
      return jsonApiResponse(result);
    } catch (error) {
      return controlErrorResponse(error);
    }
  }

  function parseTransferEnvelope(content, includeQueue) {
    if (
      typeof content !== "string"
      || transferEncoder.encode(content).byteLength > MAX_CHAT_TRANSFER_BYTES
    ) throw new RuntimeControlError("Chat export exceeds 4 MB", 413);
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (_error) {
      throw new RuntimeControlError("Chat export is not valid JSON");
    }
    const keys = includeQueue
      ? ["format", "version", "chat", "skills", "message_queue", "goal"]
      : ["format", "version", "chat", "skills"];
    const legacyKeys = includeQueue
      ? ["format", "version", "chat", "skills", "message_queue"]
      : keys;
    if (
      (!exactKeys(parsed, keys) && !exactKeys(parsed, legacyKeys))
      || parsed.format !== CHAT_TRANSFER_FORMAT
      || parsed.version !== CHAT_TRANSFER_VERSION
      || !parsed.chat
      || typeof parsed.chat.id !== "string"
    ) throw new RuntimeControlError("Chat export format is invalid");
    if (!includeQueue) return parsed;
    const queue = parsed.message_queue;
    if (
      !exactKeys(queue, ["version", "context", "next_seq", "queue"])
      || queue.context !== parsed.chat.id
    ) throw new RuntimeControlError("Chat queue export is invalid");
    const normalized = validateRuntimeControlEnvelope({
      version: queue.version,
      contexts: [{ id: queue.context, next_seq: queue.next_seq, queue: queue.queue }],
    }).contexts[0];
    return {
      base: JSON.stringify({
        format: parsed.format,
        version: parsed.version,
        chat: parsed.chat,
        skills: parsed.skills,
      }),
      queue: {
        version: queue.version,
        context: queue.context,
        next_seq: normalized.next_seq,
        queue: normalized.queue,
      },
      goal: Object.hasOwn(parsed, "goal")
        ? parsed.goal
        : { version: 1, goal: null },
    };
  }

  async function removeImportedChats(contextIds) {
    for (const context of [...contextIds].reverse()) {
      runtimeControl.removeContext(context);
      goalStore.delete(context);
      try {
        await callWorker("api", {
          path: "/api/chat_remove",
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ context }),
          bodyType: "text",
        });
      } catch (_error) {
        // Preserve the original transfer failure.
      }
    }
  }

  async function handleChatTransfer(endpoint, request) {
    try {
      await initialized;
      if (String(request.method || "GET").toUpperCase() !== "POST") {
        throw new RuntimeControlError("Method not allowed", 405);
      }
      const body = jsonInput(request.body);
      if (!body) throw new RuntimeControlError("Invalid JSON body");
      const input = validateRuntimeControlRequest(`/${endpoint}`, body);
      if (endpoint === "chat_export") {
        requireKnownContext(input.ctxid);
        const exported = await callWorker("chat_export", { context: input.ctxid });
        const base = parseTransferEnvelope(exported.content, false);
        if (base.chat.id !== input.ctxid || exported.ctxid !== input.ctxid) {
          throw new RuntimeControlError("Chat export context does not match the request", 500);
        }
        const content = JSON.stringify({
          ...base,
          message_queue: runtimeControl.exportQueue(input.ctxid),
          goal: goalStore.exportContext(input.ctxid),
        });
        if (transferEncoder.encode(content).byteLength > MAX_CHAT_TRANSFER_BYTES) {
          throw new RuntimeControlError("Chat export exceeds 4 MB", 413);
        }
        return jsonApiResponse({
          message: "Chats exported.",
          ctxid: input.ctxid,
          content,
        });
      }

      const transfers = input.chats.map((content) => parseTransferEnvelope(content, true));
      const imported = await callWorker("chat_load", {
        chats: transfers.map((item) => item.base),
      });
      const returnedIds = Array.isArray(imported?.ctxids) ? imported.ctxids : [];
      const contextIds = returnedIds.filter((context, index) => (
        typeof context === "string"
        && SAFE_CONTEXT_ID.test(context)
        && returnedIds.indexOf(context) === index
      ));
      if (
        returnedIds.length !== transfers.length
        || contextIds.length !== returnedIds.length
      ) {
        await removeImportedChats(contextIds.slice(0, 32));
        throw new RuntimeControlError("Chat import returned an invalid context list", 500);
      }
      try {
        for (let index = 0; index < contextIds.length; index += 1) {
          runtimeControl.importQueue(contextIds[index], {
            ...transfers[index].queue,
            context: contextIds[index],
          });
          goalStore.importContext(contextIds[index], transfers[index].goal);
        }
      } catch (error) {
        await removeImportedChats(contextIds);
        throw error;
      }
      publishControlSnapshot();
      for (const contextId of contextIds) publishGoalChange(contextId);
      return jsonApiResponse({ message: "Chats loaded.", ctxids: contextIds });
    } catch (error) {
      return controlErrorResponse(error);
    }
  }

  providerRelayPort.addEventListener("message", ({ data }) => {
    if (data?.type !== "provider_request") return;
    try {
      runtimeControl.beginTurn(data.context, data.turn_id);
    } catch (error) {
      sendProviderResponse({
        type: "provider_response",
        provider_request_id: data.provider_request_id,
        error: error instanceof Error ? error.message : "Provider turn is invalid",
      });
      return;
    }
    runtimeControl.runProvider(
      { context: data.context, turn_id: data.turn_id },
      () => requestProviderForContext(data),
    ).then(
      (result) => sendProviderResponse({
        type: "provider_response",
        provider_request_id: data.provider_request_id,
        result,
      }),
      (error) => sendProviderResponse({
        type: "provider_response",
        provider_request_id: data.provider_request_id,
        error: error instanceof Error ? error.message : "Provider request failed",
      }),
    );
  });
  providerRelayPort.start();

  function startNudgeContinuation(context, previousTurnId) {
    lockedWorkerTurn(context, () => callWorker("nudge_continue", {
        context,
        previous_turn_id: previousTurnId,
      })).catch((error) => {
      setStatus(
        boundedPlainText(error instanceof Error ? error.message : "Nudge continuation failed"),
        "error",
      );
    });
  }

  function startGoalContinuation(context, previousTurnId) {
    lockedWorkerTurn(context, async () => {
      const continuation = activeGoalContinuation(goalStore, context);
      if (!continuation.continue) {
        goalContinuationCounts.delete(context);
        return { status: 409, body: { message: "Goal continuation is no longer active." } };
      }
      await callWorker("goal_sync", { context, goal: goalStore.get(context) });
      return callWorker("nudge_continue", {
        context,
        previous_turn_id: previousTurnId,
      });
    })
      .catch((error) => {
        setStatus(
          boundedPlainText(error instanceof Error ? error.message : "Goal continuation failed"),
          "error",
        );
      });
  }

  const initialized = Promise.all([workerReady, providerReady]).then(async () => {
    await callProvider("configure", { config: { ...config, apiKey: "" } });
    await callWorker("configure", { config });
    setStatus(
      config.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint
        ? "WebAssembly · offline demo"
        : "WebAssembly · provider ready",
      "ready",
    );
  });

  async function runBrowserTask(task) {
    await initialized;
    const created = await callWorker("api", {
      path: "/api/chat_create",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ new_context: null }),
      bodyType: "text",
    });
    const context = String(created?.body?.ctxid || "");
    if (!context) throw new Error("Task chat could not be created");
    const records = await withActiveProjectRecords([
      { name: "text", kind: "text", value: task.prompt },
      { name: "context", kind: "text", value: context },
      { name: "message_id", kind: "text", value: crypto.randomUUID() },
      { name: "attachment_manifest", kind: "text", value: "[]" },
    ]);
    await historyMutationLock.run(context, async () => {
      const accepted = await callWorker("api", {
        path: "/api/message_async",
        method: "POST",
        headers: { "content-type": "multipart/form-data" },
        body: records,
        bodyType: "form-data",
      });
      if (Number(accepted?.status || 500) >= 400) {
        throw new Error(String(accepted?.body?.error || "Task message was not accepted"));
      }
      await waitForTurnCompletion(context);
    });
    const history = await callWorker("history_read", { context });
    const response = [...(history?.history || [])].reverse().find((message) => (
      message?.role === "assistant" && typeof message.content === "string"
    ));
    return response?.content || `Task completed in chat ${context}.`;
  }

  let taskReconcilePromise = null;
  function reconcileBrowserTasks() {
    if (taskReconcilePromise) return taskReconcilePromise;
    taskReconcilePromise = tasksApi.dispatch(TASK_ENDPOINT, { action: "reconcile" })
      .then((result) => {
        publishControlSnapshot();
        if (typeof globalThis.CustomEvent === "function") {
          globalThis.dispatchEvent?.(new CustomEvent("browser-tasks-updated", {
            detail: { tasks: tasksApi.store.list() },
          }));
        }
        return result;
      })
      .finally(() => { taskReconcilePromise = null; });
    return taskReconcilePromise;
  }

  tasksApi.setRunner(runBrowserTask);
  initialized.then(() => reconcileBrowserTasks()).catch(() => {});
  globalThis.document?.addEventListener?.("visibilitychange", () => {
    if (document.visibilityState === "visible") void reconcileBrowserTasks();
  });

  function normalizeHeaders(headers) {
    return Object.fromEntries(new Headers(headers || {}).entries());
  }

  async function serializeBody(body) {
    if (body == null) return { body: null, bodyType: "none", transfer: [] };
    if (body instanceof FormData) {
      const records = [];
      const transfer = [];
      for (const [name, value] of body.entries()) {
        if (typeof value === "string") {
          records.push({ name, kind: "text", value });
          continue;
        }
        const data = await value.arrayBuffer();
        records.push({
          name,
          kind: "file",
          filename: value.name,
          mimeType: value.type,
          data,
        });
        transfer.push(data);
      }
      return { body: records, bodyType: "form-data", transfer };
    }
    if (body instanceof Blob) {
      const data = await body.arrayBuffer();
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    if (body instanceof ArrayBuffer) {
      const data = body.slice(0);
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    if (ArrayBuffer.isView(body)) {
      const data = body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength,
      );
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    return { body: String(body), bodyType: "text", transfer: [] };
  }

  function serializedContext(body) {
    if (!Array.isArray(body)) return "";
    const record = body.find((item) => (
      item?.kind === "text" && item?.name === "context"
    ));
    return typeof record?.value === "string" ? record.value.trim() : "";
  }

  function decodeBase64(value) {
    const binary = atob(String(value || ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function responseBody(result) {
    if (result?.bodyType === "base64") return decodeBase64(result.body);
    if (result?.bodyType === "binary") return result.body || new Uint8Array();
    if (result?.bodyType === "json" && typeof result.body !== "string") {
      return JSON.stringify(result.body ?? null);
    }
    return result?.body ?? "";
  }

  function normalizeStateRequest(value) {
    const source = value && typeof value === "object" ? value : {};
    const offset = (candidate) => {
      const number = Number(candidate);
      return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
    };
    return {
      context: typeof source.context === "string" ? source.context : null,
      log_from: offset(source.log_from),
      notifications_from: offset(source.notifications_from),
      timezone: typeof source.timezone === "string"
        ? source.timezone.slice(0, 128)
        : "UTC",
    };
  }

  class LocalWebSocketClient {
    constructor(namespace) {
      this.namespace = namespace || "/";
      this.connected = false;
      this.sequence = 1;
      this.handlers = new Set();
      this.subscriptions = new Map();
      this.connectCallbacks = new Set();
      this.disconnectCallbacks = new Set();
      this.errorCallbacks = new Set();
      this.hasConnectedOnce = false;
      this.handshakeGeneration = 0;
      this.handshakePending = false;
      this.bufferedStatePushes = [];
      allSocketClients.add(this);
    }

    addHandlers(handlers) {
      for (const handler of handlers || []) this.handlers.add(handler);
    }

    async connect() {
      await initialized;
      if (this.connected) return;
      this.connected = true;
      const info = {
        runtimeId: globalThis.runtimeInfo?.id || "wasm",
        runtimeChanged: false,
        firstConnect: !this.hasConnectedOnce,
      };
      this.hasConnectedOnce = true;
      queueMicrotask(() => {
        for (const callback of this.connectCallbacks) {
          try {
            callback(info);
          } catch (error) {
            this.reportError(error);
          }
        }
      });
    }

    async disconnect() {
      if (!this.connected) return;
      this.connected = false;
      for (const callback of this.disconnectCallbacks) {
        try {
          callback("client disconnect");
        } catch (error) {
          this.reportError(error);
        }
      }
    }

    isConnected() {
      return this.connected;
    }

    async emit(eventType, data) {
      await this.connect();
      await callWorker("state", { action: "emit", eventType, payload: data || {} });
    }

    async request(eventType, data, options = {}) {
      await this.connect();
      const timeoutMs = Number(options.timeoutMs || 0);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        throw new Error("timeoutMs must be a non-negative number");
      }
      return await this.requestWithoutTimeout(eventType, data, { timeoutMs });
    }

    async requestWithoutTimeout(eventType, data, options = {}) {
      if (eventType !== "state_request") {
        return await callWorker("state", {
          action: "request",
          eventType,
          payload: data || {},
        }, [], options);
      }

      this.sequence = 1;
      const generation = ++this.handshakeGeneration;
      this.handshakePending = true;
      this.bufferedStatePushes = [];
      let stateResult;
      try {
        stateResult = latestSnapshot && runtimeControl.turnState()
          ? { snapshot: latestSnapshot, push_sequence: null }
          : await callWorker("state", {
              action: "snapshot",
              payload: normalizeStateRequest(data),
            }, [], options);
      } catch (error) {
        if (generation === this.handshakeGeneration) {
          const buffered = this.bufferedStatePushes;
          this.bufferedStatePushes = [];
          this.handshakePending = false;
          for (const push of buffered) this.deliverNow("state_push", push);
        }
        throw error;
      }
      latestSnapshot = sanitizeSnapshot(stateResult?.snapshot || stateResult);
      const snapshot = snapshotForWebUI(latestSnapshot);
      const pushBoundary = Number.isFinite(Number(stateResult?.push_sequence))
        ? Number(stateResult.push_sequence)
        : null;
      setTimeout(() => {
        if (generation !== this.handshakeGeneration) return;
        this.deliverNow("state_push", {
          runtime_epoch: workerEpoch,
          snapshot,
        });
        const buffered = this.bufferedStatePushes;
        this.bufferedStatePushes = [];
        this.handshakePending = false;
        for (const push of buffered) {
          const workerSequence = Number(push?.seq);
          if (
            pushBoundary !== null &&
            Number.isFinite(workerSequence) &&
            workerSequence <= pushBoundary
          ) {
            continue;
          }
          this.deliverNow("state_push", push);
        }
      });
      return {
        correlationId: null,
        results: [
          {
            ok: true,
            data: {
              runtime_epoch: workerEpoch,
              seq_base: 1,
            },
          },
        ],
      };
    }

    async on(eventType, callback) {
      await this.connect();
      if (!this.subscriptions.has(eventType)) {
        this.subscriptions.set(eventType, new Set());
      }
      this.subscriptions.get(eventType).add(callback);
    }

    off(eventType, callback) {
      const callbacks = this.subscriptions.get(eventType);
      if (!callbacks) return;
      if (callback) callbacks.delete(callback);
      else callbacks.clear();
      if (!callbacks.size) this.subscriptions.delete(eventType);
    }

    onConnect(callback) {
      if (typeof callback === "function") this.connectCallbacks.add(callback);
    }

    onDisconnect(callback) {
      if (typeof callback === "function") this.disconnectCallbacks.add(callback);
    }

    onError(callback) {
      if (typeof callback === "function") this.errorCallbacks.add(callback);
    }

    deliver(eventType, data) {
      if (!this.connected) return;
      if (eventType === "state_push" && this.handshakePending) {
        this.bufferedStatePushes.push(data);
        return;
      }
      this.deliverNow(eventType, data);
    }

    deliverNow(eventType, data) {
      if (!this.connected) return;
      const envelope = {
        handlerId: "wasm-runtime",
        eventId: `wasm-${Date.now()}-${this.sequence + 1}`,
        correlationId: null,
        ts: new Date().toISOString(),
        data: {
          ...data,
          ...(eventType === "state_push"
            ? {
                runtime_epoch: workerEpoch,
                seq: ++this.sequence,
              }
            : {}),
        },
      };
      for (const callback of this.subscriptions.get(eventType) || []) {
        try {
          callback(envelope);
        } catch (error) {
          this.reportError(error);
        }
      }
      for (const callback of this.subscriptions.get("*") || []) {
        try {
          callback(eventType, envelope);
        } catch (error) {
          this.reportError(error);
        }
      }
    }

    reportError(error) {
      for (const callback of this.errorCallbacks) callback(error);
    }
  }

  function normalizeNamespace(namespace) {
    const value = String(namespace || "/").trim();
    return value.startsWith("/") ? value : `/${value}`;
  }

  function getNamespacedClient(namespace) {
    const key = normalizeNamespace(namespace);
    if (!socketClients.has(key)) {
      socketClients.set(key, new LocalWebSocketClient(key));
    }
    return socketClients.get(key);
  }

  const runtime = {
    ready: initialized,

    async fetchApi(url, request = {}) {
      if (request.signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      const target = new URL(url, globalThis.location.origin);
      const endpoint = target.pathname
        .replace(/^\/+/, "")
        .replace(/^api\//, "")
        .replace(/\/$/, "");
      if (CONTROL_ENDPOINTS.has(endpoint)) {
        return handleControlEndpoint(endpoint, request);
      }
      if (endpoint === "chat_export" || endpoint === "chat_load") {
        return handleChatTransfer(endpoint, request);
      }
      if (browserPluginEndpoints.has(endpoint)) {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return jsonApiResponse({ ok: false, error: "Method not allowed." }, 405);
        }
        const input = jsonInput(request.body);
        if (!input) return jsonApiResponse({ ok: false, error: "Invalid JSON body." }, 400);
        const dispatched = browserPluginApi.dispatch(endpoint, input);
        return jsonApiResponse(dispatched.body, dispatched.status);
      }
      if (endpoint === "projects") {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return jsonApiResponse({ ok: false, error: "Method not allowed." }, 405);
        }
        const input = jsonInput(request.body);
        if (!input) return jsonApiResponse({ ok: false, error: "Invalid JSON body." }, 400);
        const result = await projectsApi.call("projects", input);
        return jsonApiResponse(result, result.ok ? 200 : 400);
      }
      if (endpoint === TASK_ENDPOINT) {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return jsonApiResponse({ ok: false, error: "Method not allowed." }, 405);
        }
        const input = jsonInput(request.body);
        if (!input) return jsonApiResponse({ ok: false, error: "Invalid JSON body." }, 400);
        const result = await tasksApi.dispatch(TASK_ENDPOINT, input);
        publishControlSnapshot();
        return jsonApiResponse(result.body, result.status);
      }
      if (endpoint === GOAL_ENDPOINT) {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return jsonApiResponse({ ok: false, error: "Method not allowed." }, 405);
        }
        const input = jsonInput(request.body);
        if (!input) return jsonApiResponse({ ok: false, error: "Invalid JSON body." }, 400);
        const result = goalApi.dispatch(GOAL_ENDPOINT, input);
        if (result.status < 400 && input.action !== "get") {
          publishGoalChange(String(input.context_id || ""));
        }
        return jsonApiResponse(result.body, result.status);
      }

      await initialized;
      await configurationQueue;
      const localResult = trustedApiResponse(endpoint, { body: request.body });
      if (localResult) {
        return new Response(responseBody(localResult), {
          status: localResult.status,
          headers: localResult.headers,
        });
      }
      if (endpoint === commandsEndpoint) {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
            status: 405,
            headers: { "content-type": "application/json" },
          });
        }
        const input = jsonInput(request.body);
        const dispatched = await commandsApi.dispatch(endpoint, input);
        if (
          dispatched.status < 400
          && dispatched.body?.resolution?.command?.name === "goal"
        ) publishGoalChange(String(input?.context_id || ""));
        return new Response(JSON.stringify(dispatched.body), {
          status: dispatched.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (modelConfigEndpoints.has(endpoint)) {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
          return new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
            status: 405,
            headers: { "content-type": "application/json" },
          });
        }
        const input = jsonInput(request.body);
        const dispatched = await modelConfigApi.dispatch(endpoint, input);
        if (
          dispatched.status < 400
          && endpoint === "plugins/_model_config/model_presets"
          && ["save", "reset"].includes(String(input?.action || ""))
        ) {
          const repaired = await projectsApi.repairPresets({
            renames: Array.isArray(input?.renames) ? input.renames : [],
            allowedNames: (dispatched.body?.presets || []).map((preset) => preset.name),
          });
          if (!repaired.ok) {
            return jsonApiResponse({ ok: false, error: repaired.error }, 500);
          }
        }
        return new Response(JSON.stringify(dispatched.body), {
          status: dispatched.status,
          headers: { "content-type": "application/json" },
        });
      }
      const serialized = await serializeBody(request.body);
      if (endpoint === "message_async" && serialized.bodyType === "form-data") {
        attachmentManifest(serialized.body, "attachments");
        serialized.body = await withActiveProjectRecords(serialized.body);
      }
      const workerOperation = () => callWorker(
          "api",
          {
            path: `${target.pathname}${target.search}`,
            method: String(request.method || "GET").toUpperCase(),
            headers: normalizeHeaders(request.headers),
            body: serialized.body,
            bodyType: serialized.bodyType,
          },
          serialized.transfer,
          { signal: request.signal },
        );
      let workerRequest;
      if (endpoint === "message_async") {
        goalContinuationCounts.set(serializedContext(serialized.body) || "new-chat", 0);
        workerRequest = lockedWorkerTurn(
          serializedContext(serialized.body) || "new-chat",
          workerOperation,
        );
      } else if (["chat_create", "chat_reset", "chat_remove"].includes(endpoint)) {
        const input = jsonInput(request.body) || {};
        workerRequest = historyMutationLock.run(
          String(input.context || input.new_context || "new-chat"),
          workerOperation,
          { signal: request.signal },
        );
      } else {
        workerRequest = workerOperation();
      }
      const result = sanitizeApiResult(endpoint, await workerRequest);
      if (result.status < 400 && endpoint === "chat_reset") {
        const input = jsonInput(request.body) || {};
        if (typeof input.context === "string" && input.context) {
          runtimeControl.queueRemove({ context: input.context });
          goalStore.delete(input.context);
          goalContinuationCounts.delete(input.context);
          publishGoalChange(input.context);
          publishControlSnapshot();
        }
      } else if (result.status < 400 && endpoint === "chat_remove") {
        const input = jsonInput(request.body) || {};
        if (typeof input.context === "string" && input.context) {
          runtimeControl.removeContext(input.context);
          goalStore.delete(input.context);
          goalContinuationCounts.delete(input.context);
          publishGoalChange(input.context);
          publishControlSnapshot();
        }
      }
      const statusCode = Number(result?.status || 200);
      const noBody = [204, 205, 304].includes(statusCode);
      return new Response(noBody ? null : responseBody(result), {
        status: statusCode,
        headers: result?.headers || {},
      });
    },

    createNamespacedClient(namespace) {
      return new LocalWebSocketClient(normalizeNamespace(namespace));
    },

    getNamespacedClient,

    getConfig() {
      return { ...config };
    },

    getStatus() {
      return { ...status };
    },

    subscribeStatus(listener) {
      if (typeof listener !== "function") return () => {};
      statusListeners.add(listener);
      listener({ ...status });
      return () => statusListeners.delete(listener);
    },

    configure(nextConfig = {}) {
      return enqueueConfiguration(async () => {
        await Promise.all([workerReady, providerReady]);
        const privateConfig = normalizeProviderConfig(nextConfig);
        const { apiKey, ...candidateConfig } = privateConfig;
        const { endpoint, model } = candidateConfig;
        setStatus("Configuring WebAssembly runtime…");
        try {
          // This worker call is queued behind any active agent turn. API calls
          // wait on configurationQueue, so no turn can observe split config.
          await callWorker("configure", { config: candidateConfig });
          await callProvider("configure", {
            config: privateConfig,
          });
        } catch (error) {
          setStatus(
            error instanceof Error ? error.message : "Runtime configuration failed",
            "error",
          );
          throw error;
        }
        config = candidateConfig;
        try {
          localStorage.setItem("a0-wasm-endpoint", endpoint);
          localStorage.setItem("a0-wasm-model", model);
        } catch (_error) {
          // Storage can be unavailable; this tab remains configured.
        }
        setStatus(
          endpoint === DEFAULT_RUNTIME_CONFIG.endpoint
            ? "WebAssembly · offline demo"
            : "WebAssembly · provider ready",
          "ready",
        );
        document.dispatchEvent(new CustomEvent("model-setup-changed"));
        return { ...config };
      });
    },
  };

  globalThis.agentZeroRuntime = runtime;

  providerWorker.addEventListener("message", ({ data }) => {
    try {
      assertWorkerMessageBudget(data);
    } catch (_error) {
      const request = providerPending.get(data?.id);
      request?.reject(new Error("Provider Worker output exceeded the browser safety budget"));
      return;
    }
    if (data.type === "ready") {
      providerReadyResolve();
      return;
    }
    if (data.type !== "result") return;
    const request = providerPending.get(data.id);
    if (!request) return;
    providerPending.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.result);
  });

  providerWorker.addEventListener("error", () => {
    const error = new Error("Provider worker failed to start");
    providerReadyReject(error);
    for (const request of providerPending.values()) request.reject(error);
    providerPending.clear();
  });

  runtimeRelayPort.addEventListener("message", ({ data }) => {
    try {
      assertWorkerMessageBudget(data);
    } catch (_error) {
      const request = pending.get(data?.id);
      request?.reject(new Error("Worker output exceeded the browser safety budget"));
      setStatus("Worker output exceeded the browser safety budget", "error");
      return;
    }
    if (data.type === "goal_tool_request") {
      const owned = runtimeControl.turnState();
      let result = { message: "Goal tool request does not belong to the active turn.", break_loop: false };
      if (
        owned
        && owned.context === data.context
        && owned.turn_id === data.turn_id
      ) {
        try {
          const input = JSON.parse(String(data.arguments || "{}"));
          result = dispatchGoalTool(goalStore, input, data.context);
          publishGoalChange(data.context);
        } catch (_error) {
          result = { message: "Goal tool arguments are invalid.", break_loop: false };
        }
      }
      sendToRuntime({
        type: "goal_tool_response",
        goal_tool_request_id: data.goal_tool_request_id,
        result,
      });
      return;
    }
    if (data.type === "turn_begin") {
      try {
        runtimeControl.beginTurn(data.context, data.turn_id);
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        turnCompletions.set(data.context, { turn_id: data.turn_id, promise, resolve });
        publishControlSnapshot();
      } catch (error) {
        setStatus(error instanceof Error ? error.message : "Provider turn is invalid", "error");
      }
      return;
    }
    if (data.type === "turn_end") {
      const continuation = pendingNudges.get(data.turn_id);
      if (continuation?.context === data.context) {
        pendingNudges.delete(data.turn_id);
      }
      runtimeControl.finishTurn(data.context, data.turn_id);
      const completion = turnCompletions.get(data.context);
      if (completion?.turn_id === data.turn_id) {
        turnCompletions.delete(data.context);
        completion.resolve();
      }
      publishControlSnapshot();
      if (continuation?.context === data.context) {
        startNudgeContinuation(data.context, data.turn_id);
      } else {
        const goalContinuation = activeGoalContinuation(goalStore, data.context);
        const completed = goalContinuationCounts.get(data.context) || 0;
        if (goalContinuation.continue && completed < 4) {
          goalContinuationCounts.set(data.context, completed + 1);
          startGoalContinuation(data.context, data.turn_id);
        } else if (!goalContinuation.continue) {
          goalContinuationCounts.delete(data.context);
        } else {
          setStatus("Goal continuation paused after four autonomous turns", "ready");
        }
      }
      return;
    }
    if (data.type === "status") {
      setStatus(boundedPlainText(data.message), data.state || "loading");
      return;
    }
    if (data.type === "progress") {
      setStatus(boundedPlainText(data.message), data.active ? "loading" : "ready");
      return;
    }
    if (data.type === "fatal") {
      const error = new Error(
        escapeHtml(data.message || "WebAssembly runtime failed", 10_000),
      );
      setStatus(error.message, "error");
      workerReadyReject(error);
      for (const client of allSocketClients) client.reportError(error);
      for (const request of pending.values()) request.reject(error);
      pending.clear();
      return;
    }
    if (data.type === "ready") {
      if (typeof data.runtime_epoch === "string" && data.runtime_epoch) {
        workerEpoch = data.runtime_epoch;
      }
      workerReadyResolve();
      return;
    }
    if (data.type === "push") {
      const pushData = data.data && typeof data.data === "object" ? data.data : {};
      latestSnapshot = sanitizeSnapshot(pushData.snapshot);
      const safePushData = {
        ...pushData,
        snapshot: snapshotForWebUI(latestSnapshot),
      };
      for (const client of allSocketClients) {
        client.deliver(data.event, safePushData);
      }
      return;
    }
    if (data.type !== "result") return;
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(escapeHtml(data.error, 10_000)));
    else request.resolve(data.result);
  });
  runtimeRelayPort.start();

  sendToWorker({ type: "connect_runtime" }, [runtimeChannel.port2]);
  sendToWorker({ type: "connect_provider" }, [providerChannel.port2]);

  worker.addEventListener("error", () => {
    const error = new Error("WebAssembly runtime worker failed to start");
    setStatus(error.message, "error");
    workerReadyReject(error);
    for (const client of allSocketClients) client.reportError(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
})();
