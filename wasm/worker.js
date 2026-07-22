import { normalizeRuntimeConfig } from "./runtime-config.js";

const PYODIDE_BASE = "https://cdn.jsdelivr.net/pyodide/v314.0.2/full/";
const WORKSPACE = "/workspace";
const safeAddEventListener = self.addEventListener.bind(self);

let pyodide;
let pushSequence = 0;
let stateCursor = {
  context: null,
  log_from: 0,
  notifications_from: 0,
  timezone: "UTC",
};
const runtimeEpoch = crypto.randomUUID();
let operationQueue = Promise.resolve();
let providerRequestId = 0;
const providerPending = new Map();
let providerMaxTurns = 8;
let activeProviderBudget = null;
let sendToControl = null;
let sendToProvider = null;
let controlPortReadyResolve;
const controlPortReady = new Promise((resolve) => {
  controlPortReadyResolve = resolve;
});
let providerPortReadyResolve;
const providerPortReady = new Promise((resolve) => {
  providerPortReadyResolve = resolve;
});

const PUSH_API_ENDPOINTS = new Set([
  "chat_create",
  "chat_remove",
  "chat_reset",
  "notification_create",
  "notifications_clear",
  "notifications_mark_read",
]);

function postStatus(message, fatal = false, state = fatal ? "error" : "loading") {
  sendToControl({
    type: fatal ? "fatal" : "status",
    message: String(message || ""),
    state,
  });
}

function postProgress(message, active, context = null) {
  sendToControl({ type: "progress", message, active, context });
}

function syncWorkspace(populate) {
  return new Promise((resolve, reject) => {
    pyodide.FS.syncfs(populate, (error) => (error ? reject(error) : resolve()));
  });
}

function enqueue(operation) {
  const queued = operationQueue.then(operation, operation);
  operationQueue = queued.catch(() => {});
  return queued;
}

function connectControlPort(port) {
  if (sendToControl || !port) return;
  sendToControl = port.postMessage.bind(port);
  port.addEventListener("message", ({ data }) => handleMessage(data));
  port.start();
  controlPortReadyResolve();
}

function connectProviderPort(port) {
  if (sendToProvider || !port) return;
  sendToProvider = port.postMessage.bind(port);
  port.addEventListener("message", ({ data }) => {
    if (data?.type !== "provider_response") return;
    const request = providerPending.get(data.provider_request_id);
    if (!request) return;
    providerPending.delete(data.provider_request_id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(JSON.stringify(data.result));
  });
  port.start();
  providerPortReadyResolve();
}

async function requestProvider(payload) {
  await providerPortReady;
  const budget = activeProviderBudget;
  if (!budget || budget.remaining < 1) {
    throw new Error("Provider requests are limited to the active agent turn");
  }
  budget.remaining -= 1;
  const providerRequestIdValue = ++providerRequestId;
  return new Promise((resolve, reject) => {
    providerPending.set(providerRequestIdValue, { resolve, reject });
    sendToProvider({
      type: "provider_request",
      provider_request_id: providerRequestIdValue,
      payload: String(payload || "{}"),
    });
  });
}

function endpointName(path) {
  const url = new URL(String(path || ""), self.location.origin);
  return url.pathname.replace(/^\/+/, "").replace(/^api\//, "").replace(/\/$/, "");
}

function arrayBufferToBase64(value) {
  const bytes = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = "";
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function jsonSafe(value) {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { __base64__: arrayBufferToBase64(value) };
  }
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  }
  return value;
}

async function runJson(expression, globals = {}) {
  const names = Object.keys(globals);
  for (const [name, value] of Object.entries(globals)) {
    pyodide.globals.set(name, value);
  }
  try {
    return JSON.parse(await pyodide.runPythonAsync(expression));
  } finally {
    for (const name of names) pyodide.globals.delete(name);
  }
}

function updateStateCursor(snapshot, request = stateCursor) {
  stateCursor = {
    context: snapshot.context || request.context || null,
    log_from: Number(snapshot.log_version) || 0,
    notifications_from: Number(snapshot.notifications_version) || 0,
    timezone: request.timezone || "UTC",
  };
}

async function snapshot(request = stateCursor) {
  const safeRequest = {
    ...stateCursor,
    ...(request || {}),
  };
  const result = await runJson(
    "json.dumps(runtime.snapshot(json.loads(_a0_state_json)))",
    { _a0_state_json: JSON.stringify(safeRequest) },
  );
  updateStateCursor(result, safeRequest);
  return result;
}

async function pushSnapshot(request = stateCursor) {
  const value = await snapshot(request);
  sendToControl({
    type: "push",
    event: "state_push",
    data: {
      runtime_epoch: runtimeEpoch,
      seq: ++pushSequence,
      snapshot: value,
    },
  });
  return value;
}

async function initialize() {
  await Promise.all([controlPortReady, providerPortReady]);
  postStatus("Loading Python WebAssembly…");
  const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
  pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });

  try {
    pyodide.FS.mkdir(WORKSPACE);
  } catch (_error) {
    // The directory already exists.
  }
  pyodide.FS.mount(pyodide.FS.filesystems.IDBFS, {}, WORKSPACE);
  await syncWorkspace(true);
  const response = await fetch("./agent.py");
  if (!response.ok) {
    throw new Error(`Could not load agent.py (${response.status})`);
  }
  pyodide.runPython(await response.text());
  pyodide.globals.set("_a0_workspace", WORKSPACE);
  pyodide.globals.set("_a0_request_provider", requestProvider);
  try {
    pyodide.runPython(`
import json as _a0_json
async def _a0_worker_provider(payload, _request=_a0_request_provider, _json=_a0_json):
    return _json.loads(await _request(_json.dumps(payload)))
runtime = WasmRuntime({'workspace': _a0_workspace}, provider=_a0_worker_provider)
del _a0_json
`);
  } finally {
    pyodide.globals.delete("_a0_request_provider");
    pyodide.globals.delete("_a0_workspace");
  }
  sendToControl({ type: "ready", runtime_epoch: runtimeEpoch });
}

const ready = initialize().catch((error) => {
  postStatus(error instanceof Error ? error.message : String(error), true);
  throw error;
});

async function configure(config) {
  const publicConfig = normalizeRuntimeConfig(config);
  const result = await runJson(
    "json.dumps({'config': runtime.configure(json.loads(_a0_config_json)), " +
      "'history': runtime.visible_history(), 'context': runtime.selected_context})",
    { _a0_config_json: JSON.stringify(publicConfig) },
  );
  await syncWorkspace(false);
  providerMaxTurns = publicConfig.maxTurns;
  return result;
}

async function beginMessage(body) {
  const started = await runJson(
    "json.dumps(runtime.begin_message_from_api(json.loads(_a0_body_json)))",
    { _a0_body_json: JSON.stringify(jsonSafe(body)) },
  );
  postStatus("Agent working…");
  postProgress("Agent working…", true, started.context);
  const cursor = stateCursor.context === started.context
    ? { ...stateCursor, context: started.context }
    : { ...stateCursor, context: started.context, log_from: 0 };
  await pushSnapshot(cursor);
  await syncWorkspace(false);
  return started;
}

async function completeMessage(started) {
  const budget = { remaining: providerMaxTurns };
  if (activeProviderBudget) {
    throw new Error("A provider-backed agent turn is already active");
  }
  activeProviderBudget = budget;
  let completed;
  try {
    completed = await runJson(
      "json.dumps(await runtime.complete_message_api(json.loads(_a0_started_json)))",
      { _a0_started_json: JSON.stringify(started) },
    );
  } finally {
    if (activeProviderBudget === budget) activeProviderBudget = null;
  }
  await syncWorkspace(false);
  await pushSnapshot({ ...stateCursor, context: started.context });
  postProgress("Waiting for input", false, started.context);
  postStatus(
    completed.result?.error ? "Runtime error" : "WASM ready",
    false,
    completed.result?.error ? "error" : "ready",
  );
  return completed;
}

async function apiRequest(data) {
  const path = String(data.path || "");
  const endpoint = endpointName(path);
  const safeBody = jsonSafe(data.body ?? null);

  if (endpoint === "message_async") {
    const started = await enqueue(async () => {
      await ready;
      return beginMessage(safeBody);
    });

    // Queue completion before acknowledging. Later configure/reset/remove calls are
    // therefore ordered behind this turn, while the HTTP-shaped response stays prompt.
    enqueue(async () => {
      try {
        await completeMessage(started);
      } catch (error) {
        postProgress("Runtime error", false, started.context);
        postStatus(error instanceof Error ? error.message : String(error), false, "error");
        try {
          await pushSnapshot({ ...stateCursor, context: started.context });
        } catch (_pushError) {
          // The original failure remains the useful error.
        }
      }
    });

    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: { message: "Message received.", context: started.context },
      bodyType: "json",
    };
  }

  return enqueue(async () => {
    await ready;
    const result = await runJson(
      "json.dumps(await runtime.handle_api(_a0_path, _a0_method, " +
        "json.loads(_a0_headers_json), json.loads(_a0_body_json)))",
      {
        _a0_path: path,
        _a0_method: String(data.method || "POST"),
        _a0_headers_json: JSON.stringify(jsonSafe(data.headers || {})),
        _a0_body_json: JSON.stringify(safeBody),
      },
    );
    if (PUSH_API_ENDPOINTS.has(endpoint) && result.status < 400) {
      await syncWorkspace(false);
      await pushSnapshot(
        endpoint === "notifications_clear"
          ? { ...stateCursor, notifications_from: 0 }
          : stateCursor,
      );
    } else if (endpoint.startsWith("wasm/") || endpoint.startsWith("settings_")) {
      await syncWorkspace(false);
    } else if (
      endpoint.includes("work_dir_file") ||
      endpoint.includes("work_dir_files") ||
      endpoint === "edit_work_dir_file"
    ) {
      await syncWorkspace(false);
    }
    return result;
  });
}

async function legacyChat(data) {
  const body = {
    text: data.message,
    context: data.context || null,
    message_id: data.messageId || null,
  };
  const started = await beginMessage(body);
  const completed = await completeMessage(started);
  if (completed.result?.error) throw new Error(completed.result.error);
  return completed.result;
}

async function handleMessage(data) {
  const { id, type } = data;
  try {
    let result;
    if (type === "api") {
      result = await apiRequest(data);
    } else if (type === "state") {
      if (data.action !== "snapshot") {
        throw new Error(`Unknown state action: ${data.action}`);
      }
      result = await enqueue(async () => {
        await ready;
        return {
          snapshot: await snapshot(data.payload || {}),
          push_sequence: pushSequence,
        };
      });
    } else if (type === "configure") {
      result = await enqueue(async () => {
        await ready;
        return configure(data.config);
      });
    } else if (type === "chat") {
      result = await enqueue(async () => {
        await ready;
        return legacyChat(data);
      });
    } else if (type === "reset") {
      result = await enqueue(async () => {
        await ready;
        const context = String(data.context || "");
        const resetResult = await runJson(
          "ctxid = _a0_context or runtime.selected_context; " +
            "runtime.reset_chat(ctxid) if ctxid else None; " +
            "json.dumps({'context': ctxid})",
          { _a0_context: context },
        );
        await syncWorkspace(false);
        await pushSnapshot({ ...stateCursor, context: resetResult.context });
        return resetResult;
      });
    } else {
      throw new Error(`Unknown worker action: ${type}`);
    }
    sendToControl({ type: "result", id, result });
  } catch (error) {
    sendToControl({
      type: "result",
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

safeAddEventListener("message", ({ data, ports }) => {
  if (data?.type === "connect_runtime") {
    connectControlPort(ports?.[0]);
    return;
  }
  if (data?.type === "connect_provider") {
    connectProviderPort(ports?.[0]);
  }
});
