const HTML_FIELDS = new Set(["detail", "error", "html", "message"]);
const LOG_TYPES = new Set(["error", "response", "tool", "user"]);
const NOTIFICATION_TYPES = new Set([
  "error",
  "info",
  "progress",
  "success",
  "warning",
]);
const outputEncoder = new TextEncoder();

export const BROWSER_EXTENSION_MANIFEST = Object.freeze({
  apply_snapshot_before: Object.freeze([
    "plugins/_model_config/extensions/webui/apply_snapshot_before/refresh-switcher.js",
  ]),
  "chat-input-box-start": Object.freeze([
    "plugins/_commands/extensions/webui/chat-input-box-start/commands-menu.html",
  ]),
  "chat-input-box-end": Object.freeze([
    "plugins/_whisper_stt/extensions/webui/chat-input-box-end/microphone-button.html",
  ]),
  "chat-input-bottom-actions-start": Object.freeze([
    "plugins/_chat_compaction/extensions/webui/chat-input-bottom-actions-start/compact-button.html",
  ]),
  "chat-input-progress-start": Object.freeze([
    "plugins/_model_config/extensions/webui/chat-input-progress-start/model-switcher.html",
    "plugins/_goal/extensions/webui/chat-input-progress-start/goal-strip.html",
  ]),
  initFw_end: Object.freeze([
    "plugins/_skills/extensions/webui/initFw_end/skills-menu-injector.js",
  ]),
  "page-head": Object.freeze([
    "plugins/_whisper_stt/extensions/webui/page-head/runtime.html",
  ]),
  "right-canvas-panels": Object.freeze([
    "extensions/webui/right-canvas-panels/files-panel.html",
  ]),
  right_canvas_register_surfaces: Object.freeze([
    "extensions/webui/right_canvas_register_surfaces/register-files.js",
  ]),
  "set_messages_after_loop": Object.freeze([
    "wasm/extensions/resolve-files.js",
  ]),
  send_message_before: Object.freeze([
    "plugins/_commands/extensions/webui/send_message_before/_10_resolve_slash_command.js",
  ]),
  "sidebar-quick-actions-dropdown-start": Object.freeze([
    "plugins/_memory/extensions/webui/sidebar-quick-actions-dropdown-start/memory-entry.html",
  ]),
  "sidebar-quick-actions-main-start": Object.freeze([
    "wasm/components/runtime-action.html",
    "plugins/_memory/extensions/webui/_sidebar-quick-actions-main-start/memory-entry.html",
  ]),
  "voice-settings-main": Object.freeze([
    "plugins/_whisper_stt/extensions/webui/voice-settings-main/browser-speech-card.html",
  ]),
});

const RUNTIME_BANNER = Object.freeze({
  id: "wasm-runtime",
  type: "info",
  title: "WebAssembly runtime",
  html: "Agent Zero is running locally in this browser. Browser sandbox limits apply.",
  priority: 100,
  dismissible: false,
  cta_text: "Runtime settings",
  cta_action: "open-modal:/wasm/components/runtime-settings.html",
});

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function text(value, maxLength = 200_000) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function integer(value, fallback = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.min(maximum, Math.max(0, Math.trunc(parsed)))
    : fallback;
}

function identifier(value, fallback = "") {
  const candidate = text(value, 128);
  return /^[A-Za-z0-9_-]{1,128}$/.test(candidate) ? candidate : fallback;
}

export function escapeHtml(value, maxLength = 200_000) {
  return text(value, maxLength)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function plainText(value, maxLength = 200_000) {
  return text(value, maxLength).replace(/<[^>]*>/g, "");
}

function attachmentPath(value) {
  if (typeof value !== "string") return "";
  const path = value;
  const segments = path.split("/");
  return path
    && !path.startsWith("/")
    && !path.startsWith("\\")
    && !/^[A-Za-z]:[\\/]/.test(path)
    && !path.includes("\\")
    && !/[\u0000-\u001f\u007f]/.test(path)
    && outputEncoder.encode(path).byteLength <= 1024
    && segments.length <= 32
    && segments.every((segment) => (
      segment
      && segment !== "."
      && segment !== ".."
      && outputEncoder.encode(segment).byteLength <= 240
    ))
    ? path
    : "";
}

function sanitizeMessageQueue(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 64).map((entry) => {
    const source = record(entry);
    const fullText = text(source.text, 32_000);
    const attachments = (Array.isArray(source.attachments) ? source.attachments : [])
      .filter((item) => typeof item === "string")
      .slice(0, 32)
      .map(attachmentPath)
      .filter(Boolean);
    return {
      id: identifier(source.id),
      seq: integer(source.seq, 0, 1_000_000_000),
      text: fullText.length > 100 ? fullText.slice(0, 100) + "..." : fullText,
      attachments,
      attachment_count: attachments.length,
    };
  }).filter((item) => item.id);
}

function sanitizeContext(value) {
  const source = record(value);
  const id = identifier(source.id);
  if (!id) return null;
  const context = {
    id,
    name: text(source.name, 100) || "New Chat",
    created_at: text(source.created_at, 64),
    no: integer(source.no),
    log_guid: identifier(source.log_guid),
    log_version: integer(source.log_version),
    log_length: integer(source.log_length),
    paused: Boolean(source.paused),
    last_message: text(source.last_message, 64),
    type: "chat",
    running: Boolean(source.running),
    agent_profile: "",
    agent_profile_label: "",
  };
  if (Array.isArray(source.message_queue)) {
    context.message_queue = sanitizeMessageQueue(source.message_queue);
  }
  return context;
}

function sanitizeKvps(value, type) {
  const source = record(value);
  const result = {};
  if (type === "user" && Array.isArray(source.attachments)) {
    result.attachments = source.attachments
      .filter((item) => typeof item === "string")
      .slice(0, 32)
      .map((item) => item.slice(0, 255));
  }
  if (type === "tool") {
    const toolName = text(source._tool_name || source.tool_name, 128);
    if (toolName) result.tool_name = toolName;
  }
  if (typeof source.finished === "boolean") result.finished = source.finished;
  return result;
}

function sanitizeLog(value, index) {
  const source = record(value);
  const type = text(source.type, 32);
  if (!LOG_TYPES.has(type)) return null;
  return {
    no: integer(source.no, index),
    id: identifier(source.id, `wasm-log-${index}`),
    type,
    heading: text(source.heading, 1_000),
    content: text(source.content),
    kvps: sanitizeKvps(source.kvps, type),
    timestamp: Number.isFinite(Number(source.timestamp)) ? Number(source.timestamp) : 0,
    agentno: 0,
  };
}

function sanitizeNotification(value, index) {
  const source = record(value);
  const type = text(source.type, 32);
  return {
    id: identifier(source.id, `wasm-notification-${index}`),
    type: NOTIFICATION_TYPES.has(type) ? type : "info",
    message: escapeHtml(source.message),
    title: text(source.title, 500),
    detail: escapeHtml(source.detail),
    display_time: integer(source.display_time, 3, 3_600),
    group: text(source.group, 128),
    priority: integer(source.priority, 10, 10_000),
    read: Boolean(source.read),
    timestamp: text(source.timestamp, 64),
  };
}

export function sanitizeSnapshot(value) {
  const source = record(value);
  const contexts = (Array.isArray(source.contexts) ? source.contexts : [])
    .slice(0, 500)
    .map(sanitizeContext)
    .filter(Boolean);
  const logs = (Array.isArray(source.logs) ? source.logs : [])
    .slice(0, 10_000)
    .map(sanitizeLog)
    .filter(Boolean);
  const notifications = (Array.isArray(source.notifications) ? source.notifications : [])
    .slice(0, 500)
    .map(sanitizeNotification);
  return {
    deselect_chat: Boolean(source.deselect_chat),
    context: identifier(source.context),
    contexts,
    tasks: [],
    logs,
    log_guid: identifier(source.log_guid),
    log_version: integer(source.log_version),
    log_progress: plainText(source.log_progress, 10_000),
    log_progress_active: Boolean(source.log_progress_active),
    paused: Boolean(source.paused),
    notifications,
    notifications_guid: identifier(source.notifications_guid),
    notifications_version: integer(source.notifications_version),
  };
}

function parseRequestBody(value) {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch (_error) {
      return {};
    }
  }
  return record(value);
}

function jsonResponse(body) {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body,
    bodyType: "json",
  };
}

export function trustedApiResponse(endpoint, request = {}) {
  if (endpoint === "banners") {
    return jsonResponse({ banners: [{ ...RUNTIME_BANNER }] });
  }
  if (endpoint !== "load_webui_extensions") return null;
  const body = parseRequestBody(request.body);
  let paths = [...(BROWSER_EXTENSION_MANIFEST[text(body.extension_point, 128)] || [])];
  if (Array.isArray(body.filters) && body.filters.length) {
    const suffixes = body.filters
      .filter((item) => typeof item === "string" && item.startsWith("*."))
      .map((item) => item.slice(1));
    if (suffixes.length) paths = paths.filter((path) => suffixes.some((suffix) => path.endsWith(suffix)));
  }
  return jsonResponse({ extensions: paths });
}

function sanitizeJson(value, key = "", depth = 0) {
  if (depth > 16) return null;
  if (typeof value === "string") {
    return HTML_FIELDS.has(key) ? escapeHtml(value) : text(value, 2_000_000);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 10_000).map((item) => sanitizeJson(item, key, depth + 1));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, 10_000)) {
      if (["__proto__", "constructor", "prototype"].includes(childKey)) continue;
      result[childKey.slice(0, 256)] = sanitizeJson(childValue, childKey, depth + 1);
    }
    return result;
  }
  return null;
}

function sanitizeHeaders(value) {
  const source = record(value);
  const allowed = new Set([
    "cache-control",
    "content-disposition",
    "content-length",
    "content-type",
  ]);
  const headers = {};
  for (const [name, rawValue] of Object.entries(source)) {
    if (!allowed.has(name.toLowerCase()) || typeof rawValue !== "string") continue;
    headers[name] = rawValue.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 2_000);
  }
  return headers;
}

export function sanitizeApiResult(endpoint, value) {
  assertWorkerMessageBudget(value);
  const source = record(value);
  const status = integer(source.status, 200, 599);
  const bodyType = ["base64", "binary", "json", "text"].includes(source.bodyType)
    ? source.bodyType
    : "text";
  let body = source.body;
  if (bodyType === "json") {
    body = endpoint === "poll" ? sanitizeSnapshot(body) : sanitizeJson(body);
  } else if (bodyType === "base64") {
    body = typeof body === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(body) ? body : "";
  } else if (bodyType === "text") {
    body = text(body, 12 * 1024 * 1024);
  }
  return {
    status: status >= 100 ? status : 200,
    headers: sanitizeHeaders(source.headers),
    body,
    bodyType,
  };
}
import { assertWorkerMessageBudget } from "./message-budget.js";
