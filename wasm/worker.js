import { normalizeRuntimeConfig } from "./runtime-config.js";
import { BrowserSkillsRuntime } from "../plugins/_skills/wasm/runtime.js";
import {
  BrowserMemoryRuntime,
  MEMORY_TOOL_SCHEMAS,
} from "../plugins/_memory/wasm/runtime.js";
import { postBoundedWorkerMessage } from "./message-budget.js";
import { GOAL_TOOL_SPEC } from "../plugins/_goal/wasm/runtime.js";

const PYODIDE_BASE = "https://cdn.jsdelivr.net/pyodide/v314.0.2/full/";
const WORKSPACE = "/workspace";
const CHAT_TRANSFER_FORMAT = "agent-zero-wasm-chat";
const CHAT_TRANSFER_VERSION = 1;
const MAX_CHAT_TRANSFER_BYTES = 4 * 1024 * 1024;
const safeAddEventListener = self.addEventListener.bind(self);
const textEncoder = new TextEncoder();

let pyodide;
let memoryRuntime;
let skillsRuntime;
const activeProjects = new Map();
const activeGoalSnapshots = new Map();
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
const goalToolPending = new Map();
let goalToolRequestId = 0;
let providerMaxTurns = 8;
let activeProviderBudget = null;
let sendToControl = null;
let rawSendToControl = null;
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
const PERSISTED_MUTATION_ENDPOINTS = new Set([
  "chat_create",
  "chat_remove",
  "chat_reset",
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
  if (rawSendToControl || !port) return;
  rawSendToControl = port.postMessage.bind(port);
  sendToControl = (message, transfer = []) => (
    postBoundedWorkerMessage(rawSendToControl, message, transfer)
  );
  port.addEventListener("message", ({ data }) => {
    if (data?.type === "goal_tool_response") {
      const request = goalToolPending.get(data.goal_tool_request_id);
      if (!request) return;
      goalToolPending.delete(data.goal_tool_request_id);
      request.resolve(String(data.result?.message || "Goal tool failed."));
      return;
    }
    handleMessage(data);
  });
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
      context: budget.context,
      turn_id: budget.turn_id,
      payload: String(payload || "{}"),
    });
  });
}

async function requestGoalTool(argumentsValue) {
  const budget = activeProviderBudget;
  if (!budget) throw new Error("Goal tools are limited to the active agent turn");
  const requestIdValue = ++goalToolRequestId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!goalToolPending.delete(requestIdValue)) return;
      reject(new Error("Goal tool request timed out"));
    }, 30_000);
    goalToolPending.set(requestIdValue, {
      resolve: (value) => { clearTimeout(timeout); resolve(value); },
      reject: (error) => { clearTimeout(timeout); reject(error); },
    });
    sendToControl({
      type: "goal_tool_request",
      goal_tool_request_id: requestIdValue,
      context: budget.context,
      turn_id: budget.turn_id,
      arguments: JSON.stringify(argumentsValue),
    });
  });
}

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function parseChatTransfer(value) {
  if (typeof value !== "string" || textEncoder.encode(value).byteLength > MAX_CHAT_TRANSFER_BYTES) {
    throw new Error("Chat export exceeds 4 MB");
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (_error) {
    throw new Error("Chat export is not valid JSON");
  }
  if (
    !exactKeys(parsed, ["format", "version", "chat", "skills"])
    || parsed.format !== CHAT_TRANSFER_FORMAT
    || parsed.version !== CHAT_TRANSFER_VERSION
    || !parsed.chat
  ) throw new Error("Chat export format is invalid");
  parsed.skills = skillsRuntime.validateContext(parsed.skills);
  return parsed;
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

function jsonObjectBody(value) {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (_error) {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function boundedProjectText(value, maximum) {
  if (typeof value !== "string" || value.length > maximum || textEncoder.encode(value).byteLength > maximum * 2) {
    throw new Error("Project context is invalid");
  }
  return value;
}

function projectContext(body) {
  if (!Array.isArray(body)) return null;
  const fields = body.filter((item) => item?.kind === "text" && item?.name === "project_context");
  if (fields.length !== 1 || typeof fields[0].value !== "string" || textEncoder.encode(fields[0].value).byteLength > 64 * 1024) {
    throw new Error("Project context is invalid");
  }
  let value;
  try { value = JSON.parse(fields[0].value); } catch (_error) {
    throw new Error("Project context is invalid");
  }
  if (value === null) return null;
  if (!exactKeys(value, [
    "id", "name", "title", "description", "instructions", "color",
    "include_agents_md", "selected_preset",
  ])) throw new Error("Project context is invalid");
  if (
    typeof value.id !== "string" || !/^project-[0-9a-f]{32}$/.test(value.id)
    || typeof value.include_agents_md !== "boolean" || value.include_agents_md
  ) throw new Error("Project context is invalid");
  return {
    id: value.id,
    name: boundedProjectText(value.name, 64),
    title: boundedProjectText(value.title, 120),
    description: boundedProjectText(value.description, 4_000),
    instructions: boundedProjectText(value.instructions, 24_000),
    color: boundedProjectText(value.color, 9),
    include_agents_md: false,
    selected_preset: boundedProjectText(value.selected_preset, 100),
  };
}

function messageContext(body) {
  if (!Array.isArray(body)) return "";
  const field = body.find((item) => item?.kind === "text" && item?.name === "context");
  return typeof field?.value === "string" ? field.value.trim() : "";
}

function projectPromptMessages(contextId) {
  const project = activeProjects.get(String(contextId || ""));
  if (!project) return [];
  const overview = [
    `Active project: ${project.title} (${project.name}).`,
    project.description && `Project description: ${project.description}`,
    `Project model preset: ${project.selected_preset}.`,
  ].filter(Boolean).join("\n");
  return [
    { role: "system", content: overview },
    ...(project.instructions ? [{ role: "system", content: `Project instructions:\n${project.instructions}` }] : []),
  ];
}

function goalContext(body) {
  if (!Array.isArray(body)) return null;
  const fields = body.filter((item) => item?.kind === "text" && item?.name === "goal_context");
  if (fields.length !== 1 || typeof fields[0].value !== "string" || textEncoder.encode(fields[0].value).byteLength > 32 * 1024) {
    throw new Error("Goal context is invalid");
  }
  let value;
  try { value = JSON.parse(fields[0].value); } catch (_error) {
    throw new Error("Goal context is invalid");
  }
  if (value === null) return null;
  if (!exactKeys(value, [
    "context_id", "objective", "status", "created_by", "token_budget",
    "created_at", "active_since", "elapsed_seconds", "updated_at", "note",
  ])) throw new Error("Goal context is invalid");
  if (
    typeof value.context_id !== "string"
    || typeof value.objective !== "string" || value.objective.length > 4096
    || !["active", "paused", "complete", "blocked"].includes(value.status)
    || !["user", "model"].includes(value.created_by)
    || typeof value.note !== "string" || value.note.length > 4096
  ) throw new Error("Goal context is invalid");
  return structuredClone(value);
}

function goalPromptMessages(contextId) {
  const goal = activeGoalSnapshots.get(String(contextId || ""));
  if (!goal || goal.status !== "active") return [];
  return [{
    role: "system",
    content: [
      "## current goal",
      `status: ${goal.status}`,
      `objective: ${goal.objective}`,
      `created by: ${goal.created_by}`,
      `updated: ${goal.updated_at}`,
      "",
      "Keep working autonomously while this goal is active. Mark it complete once achieved, or blocked only when no safe in-scope action can continue.",
    ].join("\n"),
  }];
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
  skillsRuntime = new BrowserSkillsRuntime();
  memoryRuntime = new BrowserMemoryRuntime();
  await Promise.all([skillsRuntime.initialize(), memoryRuntime.initialize()]);

  // Chrome 137+ can exhaust its renderer data limit when Pyodide's JSPI path
  // runs inside a dedicated Worker (pyodide/pyodide#6106). Keep the pinned
  // runtime on its Asyncify path until that browser regression is resolved.
  delete WebAssembly.Suspending;
  delete WebAssembly.promising;
  const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
  pyodide = await loadPyodide({
    indexURL: PYODIDE_BASE,
    enableRunUntilComplete: false,
  });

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
  pyodide.globals.set(
    "_a0_external_prompt",
    (contextId, query) => JSON.stringify([
      ...projectPromptMessages(String(contextId || "")),
      ...goalPromptMessages(String(contextId || "")),
      ...skillsRuntime.promptMessages(String(contextId || "")),
      ...memoryRuntime.promptMessages(String(query || "")),
    ]),
  );
  pyodide.globals.set(
    "_a0_external_tool",
    async (name, argsJson) => {
      const toolName = String(name || "");
      const args = JSON.parse(String(argsJson || "{}"));
      return toolName === "goal"
        ? requestGoalTool(args)
        : memoryRuntime.handleTool(toolName, args);
    },
  );
  pyodide.globals.set("_a0_external_tools_json", JSON.stringify([
    ...MEMORY_TOOL_SCHEMAS,
    { type: "function", function: GOAL_TOOL_SPEC },
  ]));
  try {
    pyodide.runPython(`
import json as _a0_json
async def _a0_worker_provider(payload, _request=_a0_request_provider, _json=_a0_json):
    return _json.loads(await _request(_json.dumps(payload)))
def _a0_worker_external_prompt(context_id, query, _request=_a0_external_prompt):
    return str(_request(str(context_id), str(query)))
async def _a0_worker_external_tool(name, arguments, _request=_a0_external_tool, _json=_a0_json):
    return str(await _request(str(name), _json.dumps(arguments)))
runtime = WasmRuntime({
    'workspace': _a0_workspace,
    'external_prompt_hook': _a0_worker_external_prompt,
    'external_tools': _a0_json.loads(_a0_external_tools_json),
    'external_tool_handler': _a0_worker_external_tool,
}, provider=_a0_worker_provider)
del _a0_json
`);
  } finally {
    pyodide.globals.delete("_a0_external_tools_json");
    pyodide.globals.delete("_a0_external_tool");
    pyodide.globals.delete("_a0_external_prompt");
    pyodide.globals.delete("_a0_request_provider");
    pyodide.globals.delete("_a0_workspace");
  }
  const contextIds = await runJson("json.dumps(list(runtime.contexts))");
  await skillsRuntime.retainContexts(contextIds);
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
  await syncWorkspace(true);
  const context = messageContext(body);
  const project = projectContext(body);
  const goal = goalContext(body);
  if (context) {
    if (project) activeProjects.set(context, project);
    else activeProjects.delete(context);
    if (goal) activeGoalSnapshots.set(context, goal);
    else activeGoalSnapshots.delete(context);
  }
  const started = await runJson(
    "runtime.reload_state(); json.dumps(runtime.begin_message_from_api(json.loads(_a0_body_json)))",
    { _a0_body_json: JSON.stringify(jsonSafe(body)) },
  );
  if (project) activeProjects.set(started.context, project);
  else activeProjects.delete(started.context);
  if (goal) activeGoalSnapshots.set(started.context, goal);
  else activeGoalSnapshots.delete(started.context);
  return announceStarted(started);
}

async function beginNudge(context) {
  await syncWorkspace(true);
  const started = await runJson(
    "runtime.reload_state(); json.dumps(runtime.begin_nudge(_a0_context_id))",
    { _a0_context_id: String(context || "") },
  );
  return announceStarted(started);
}

async function announceStarted(started) {
  await skillsRuntime.ensureContext(started.context);
  started.turn_id = crypto.randomUUID();
  sendToControl({
    type: "turn_begin",
    context: started.context,
    turn_id: started.turn_id,
  });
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
  const budget = {
    remaining: providerMaxTurns,
    context: started.context,
    turn_id: started.turn_id,
  };
  if (activeProviderBudget) {
    throw new Error("A provider-backed agent turn is already active");
  }
  activeProviderBudget = budget;
  let completed;
  try {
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
    if (completed.result?.cancelled) {
      postProgress("Continuing after nudge…", true, started.context);
      postStatus("Nudge continuation queued…", false, "loading");
    } else {
      postProgress("Waiting for input", false, started.context);
      postStatus(
        completed.result?.error ? "Runtime error" : "WASM ready",
        false,
        completed.result?.error ? "error" : "ready",
      );
    }
    return completed;
  } finally {
    sendToControl({
      type: "turn_end",
      context: started.context,
      turn_id: started.turn_id,
    });
  }
}

async function exportChat(context) {
  const contextId = String(context || "");
  const chat = await runJson(
    "json.dumps(runtime.export_chat(_a0_context_id))",
    { _a0_context_id: contextId },
  );
  const content = JSON.stringify({
    format: CHAT_TRANSFER_FORMAT,
    version: CHAT_TRANSFER_VERSION,
    chat,
    skills: skillsRuntime.exportContext(contextId),
  });
  if (textEncoder.encode(content).byteLength > MAX_CHAT_TRANSFER_BYTES) {
    throw new Error("Chat export exceeds 4 MB");
  }
  return { ctxid: contextId, content };
}

async function loadChats(chats) {
  if (!Array.isArray(chats) || !chats.length || chats.length > 32) {
    throw new Error("chats must contain 1 to 32 exports");
  }
  const parsed = chats.map(parseChatTransfer);
  const normalizedChats = [];
  for (const item of parsed) {
    normalizedChats.push(await runJson(
      "json.dumps(runtime.validate_chat_import(json.loads(_a0_chat_json)))",
      { _a0_chat_json: JSON.stringify(item.chat) },
    ));
  }
  const contextIds = [];
  try {
    for (let index = 0; index < parsed.length; index += 1) {
      const contextId = await runJson(
        "json.dumps(runtime.import_chat(json.loads(_a0_chat_json)))",
        { _a0_chat_json: JSON.stringify(normalizedChats[index]) },
      );
      contextIds.push(contextId);
      await skillsRuntime.importContext(contextId, parsed[index].skills);
    }
    await syncWorkspace(false);
    await pushSnapshot({ ...stateCursor, context: contextIds[0] || null });
    return { ctxids: contextIds };
  } catch (error) {
    let rollbackError = null;
    for (const contextId of [...contextIds].reverse()) {
      try {
        await runJson(
          "runtime.remove_chat(_a0_context_id); json.dumps(True)",
          { _a0_context_id: contextId },
        );
        await skillsRuntime.removeContext(contextId);
      } catch (cleanupError) {
        rollbackError ||= cleanupError;
      }
    }
    try {
      await syncWorkspace(false);
      await pushSnapshot(stateCursor);
    } catch (cleanupError) {
      rollbackError ||= cleanupError;
    }
    if (rollbackError) {
      throw new AggregateError([error, rollbackError], "Chat import rollback failed");
    }
    throw error;
  }
}

function queueCompletion(started) {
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
    queueCompletion(started);

    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: { message: "Message received.", context: started.context },
      bodyType: "json",
    };
  }

  return enqueue(async () => {
    await ready;
    if (endpoint === "plugins/_memory/memory_dashboard") {
      const pluginBody = jsonObjectBody(safeBody);
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: await memoryRuntime.handleDashboard(pluginBody),
        bodyType: "json",
      };
    }
    const pluginBody = jsonObjectBody(safeBody);
    if (PERSISTED_MUTATION_ENDPOINTS.has(endpoint)) {
      await syncWorkspace(true);
      await runJson("json.dumps(runtime.reload_state())");
    }
    if (endpoint === "plugins/_skills/skills_catalog") {
      const contextStatus = await runJson(
        "json.dumps(runtime.context_status(_a0_context_id))",
        { _a0_context_id: String(pluginBody.context_id || "") },
      );
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: await skillsRuntime.handleApi(pluginBody, {
          contextAvailable: contextStatus.exists,
          contextRunning: contextStatus.running,
        }),
        bodyType: "json",
      };
    }
    if (endpoint === "plugins" && pluginBody.plugin_name === "_skills") {
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: skillsRuntime.handlePluginAction(pluginBody),
        bodyType: "json",
      };
    }
    if (endpoint === "plugins" && pluginBody.plugin_name === "_memory") {
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: memoryRuntime.handlePluginAction(pluginBody),
        bodyType: "json",
      };
    }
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
    if (result.status < 400 && endpoint === "chat_create" && result.body?.ctxid) {
      await skillsRuntime.ensureContext(String(result.body.ctxid));
    } else if (result.status < 400 && endpoint === "chat_reset") {
      await skillsRuntime.resetContext(String(pluginBody.context || ""));
      activeProjects.delete(String(pluginBody.context || ""));
      activeGoalSnapshots.delete(String(pluginBody.context || ""));
    } else if (result.status < 400 && endpoint === "chat_remove") {
      await skillsRuntime.removeContext(String(pluginBody.context || ""));
      activeProjects.delete(String(pluginBody.context || ""));
      activeGoalSnapshots.delete(String(pluginBody.context || ""));
    }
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
        if (resetResult.context) await skillsRuntime.resetContext(resetResult.context);
        await syncWorkspace(false);
        await pushSnapshot({ ...stateCursor, context: resetResult.context });
        return resetResult;
      });
    } else if (type === "chat_export") {
      result = await enqueue(async () => {
        await ready;
        return exportChat(data.context);
      });
    } else if (type === "chat_load") {
      result = await enqueue(async () => {
        await ready;
        await syncWorkspace(true);
        await runJson("json.dumps(runtime.reload_state())");
        return loadChats(data.chats);
      });
    } else if (type === "history_read") {
      result = await enqueue(async () => {
        await ready;
        await syncWorkspace(true);
        return runJson(
          "runtime.reload_state(); json.dumps({'context': _a0_context_id, 'history': runtime.read_history(_a0_context_id)})",
          { _a0_context_id: String(data.context || "") },
        );
      });
    } else if (type === "history_write") {
      result = await enqueue(async () => {
        await ready;
        await syncWorkspace(true);
        const written = await runJson(
          "runtime.reload_state(); json.dumps({'context': _a0_context_id, 'history': runtime.replace_history(_a0_context_id, json.loads(_a0_history_json))})",
          {
            _a0_context_id: String(data.context || ""),
            _a0_history_json: JSON.stringify(data.history),
          },
        );
        await syncWorkspace(false);
        await pushSnapshot({ ...stateCursor, context: written.context, log_from: 0 });
        return written;
      });
    } else if (type === "goal_sync") {
      result = await enqueue(async () => {
        await ready;
        const context = String(data.context || "");
        const goal = goalContext([{
          name: "goal_context",
          kind: "text",
          value: JSON.stringify(data.goal ?? null),
        }]);
        if (goal && goal.context_id !== context) throw new Error("Goal context does not match its chat");
        if (goal) activeGoalSnapshots.set(context, goal);
        else activeGoalSnapshots.delete(context);
        return { context, synced: true };
      });
    } else if (type === "nudge_continue") {
      const started = await enqueue(async () => {
        await ready;
        return beginNudge(data.context);
      });
      queueCompletion(started);
      result = {
        message: "Process reset, agent nudged.",
        ctxid: started.context,
        turn_id: started.turn_id,
      };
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
