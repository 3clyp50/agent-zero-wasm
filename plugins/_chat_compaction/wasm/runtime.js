const JOURNAL_VERSION = 1;
const DEFAULT_KEY_PREFIX = "agent-zero-wasm:chat-compaction:v1:";
const MAX_MESSAGES = 500;
const MAX_SYSTEM_MESSAGES = 16;
const MAX_CONTENT_CHARS = 64_000;
const MAX_CONTENT_BYTES = 128_000;
const MAX_SUMMARY_CHARS = 64_000;
const MAX_SUMMARY_BYTES = 128_000;
const MAX_HISTORY_BYTES = 1_048_576;
const MAX_JOURNAL_BYTES = 3_145_728;
const MAX_TOOL_CALLS = 16;
const MAX_TOOL_ARGUMENT_BYTES = 32_000;
const MAX_CONTEXT_ID = 128;
const MAX_GRAPH_DEPTH = 8;
const MAX_GRAPH_NODES = 2_048;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const CREDENTIAL_KEYS = new Set([
  "access_token", "api_key", "api_token", "auth", "auth_token", "authorization", "bearer",
  "client_secret", "cookie", "credential", "credentials", "github_token",
  "gitlab_token", "hidden_draft", "password", "private_key", "provider_config",
  "provider_credentials", "provider_key", "reasoning_trace", "refresh_token",
  "secret", "session_id", "session_token", "set_cookie", "token", "passwd",
  "passphrase",
]);
const CREDENTIAL_KEY_SUFFIXES = [
  "_access_token", "_api_key", "_auth_token", "_client_secret", "_credential",
  "_credentials", "_github_token", "_gitlab_token", "_password", "_private_key",
  "_refresh_token", "_secret", "_session_token", "_token", "_passwd", "_passphrase",
];
const TRANSIENT_OR_CREDENTIAL_VALUE = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/i,
  /\b(?:sk-|ghp_|glpat-)[A-Za-z0-9._-]{8,}/i,
  /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|private[_-]?key|refresh[_-]?token|session[_-]?(?:id|token))\s*(?:=|:)\s*["']?[A-Za-z0-9._~+/-]{4,}/i,
  /\bset-cookie\s*:\s*[^\s;=]+=[^\s;]{4,}/i,
];
const MESSAGE_ROLES = new Set(["system", "user", "assistant", "tool"]);
const JOURNAL_PHASES = new Set(["backup", "summarizing", "prepared", "committed"]);
const runningByStorage = new WeakMap();

export const COMPACTION_JOURNAL_VERSION = JOURNAL_VERSION;
export const COMPACTION_JOURNAL_KEY_PREFIX = DEFAULT_KEY_PREFIX;
export const COMPACTION_LIMITS = Object.freeze({
  messages: MAX_MESSAGES,
  systemMessages: MAX_SYSTEM_MESSAGES,
  historyBytes: MAX_HISTORY_BYTES,
  summaryBytes: MAX_SUMMARY_BYTES,
  journalBytes: MAX_JOURNAL_BYTES,
});

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownKeys(value) {
  return value && typeof value === "object" ? Object.getOwnPropertyNames(value) : [];
}

function exactKeys(value, expected, label) {
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object`);
  const actual = ownKeys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} has unsupported or missing fields`);
  }
}

function auditKey(key, label) {
  if (UNSAFE_KEYS.has(key)) throw new Error(`${label} contains an unsafe object key`);
  const normalized = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const credentialKey = CREDENTIAL_KEYS.has(normalized)
    || CREDENTIAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
    || normalized.startsWith("provider_config_")
    || normalized.startsWith("hidden_draft_")
    || normalized.startsWith("authorization_");
  if (credentialKey) {
    throw new Error(`${label} contains a credential-like or transient field`);
  }
}

function boundedString(value, label, { chars, bytes, required = false, multiline = true } = {}) {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (required && !value.trim()) throw new Error(`${label} is required`);
  const controls = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (controls.test(value)) throw new Error(`${label} contains control characters`);
  if (TRANSIENT_OR_CREDENTIAL_VALUE.some((pattern) => pattern.test(value))) {
    throw new Error(`${label} contains credential-like material`);
  }
  if (value.length > chars || encoder.encode(JSON.stringify(value)).byteLength > bytes + 2) {
    throw new Error(`${label} is too large`);
  }
  return value;
}

function normalizePublicValue(value, label, budget = { nodes: 0 }, depth = 0) {
  budget.nodes += 1;
  if (budget.nodes > MAX_GRAPH_NODES || depth > MAX_GRAPH_DEPTH) {
    throw new Error(`${label} is too deeply nested or complex`);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return boundedString(value, label, { chars: 16_000, bytes: MAX_TOOL_ARGUMENT_BYTES });
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 128) throw new Error(`${label} array is too large`);
    return value.map((item, index) => normalizePublicValue(item, `${label}[${index}]`, budget, depth + 1));
  }
  if (!isPlainRecord(value)) throw new Error(`${label} must contain public JSON data only`);
  const result = Object.create(null);
  for (const key of ownKeys(value)) {
    auditKey(key, label);
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error(`${label} contains an invalid key`);
    result[key] = normalizePublicValue(value[key], `${label}.${key}`, budget, depth + 1);
  }
  return result;
}

function normalizeToolCall(value, index) {
  const label = `Tool call ${index + 1}`;
  for (const key of ownKeys(value)) auditKey(key, label);
  exactKeys(value, ["id", "name", "arguments"], label);
  const id = boundedString(value.id, `${label} ID`, { chars: 128, bytes: 128, required: true, multiline: false });
  const name = boundedString(value.name, `${label} name`, { chars: 128, bytes: 128, required: true, multiline: false });
  if (!/^[A-Za-z0-9_.:-]+$/.test(id) || !/^[A-Za-z0-9_.:-]+$/.test(name)) {
    throw new Error(`${label} identity is invalid`);
  }
  const args = normalizePublicValue(value.arguments, `${label} arguments`);
  if (encoder.encode(canonicalStringify(args)).byteLength > MAX_TOOL_ARGUMENT_BYTES) {
    throw new Error(`${label} arguments are too large`);
  }
  return { id, name, arguments: args };
}

function normalizeMessage(value, index) {
  const label = `Message ${index + 1}`;
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object`);
  for (const key of ownKeys(value)) auditKey(key, label);
  if (!MESSAGE_ROLES.has(value.role)) throw new Error(`${label} role is invalid`);
  if (value.role === "assistant" && Object.hasOwn(value, "tool_calls")) {
    exactKeys(value, ["role", "content", "tool_calls"], label);
    if (!Array.isArray(value.tool_calls) || value.tool_calls.length < 1 || value.tool_calls.length > MAX_TOOL_CALLS) {
      throw new Error(`${label} tool calls are invalid`);
    }
    const toolCalls = value.tool_calls.map(normalizeToolCall);
    if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) {
      throw new Error(`${label} has duplicate tool call IDs`);
    }
    return {
      role: "assistant",
      content: boundedString(value.content, `${label} content`, { chars: MAX_CONTENT_CHARS, bytes: MAX_CONTENT_BYTES }),
      tool_calls: toolCalls,
    };
  }
  if (value.role === "tool") {
    exactKeys(value, ["role", "content", "tool_call_id"], label);
    const toolCallId = boundedString(value.tool_call_id, `${label} tool call ID`, {
      chars: 128, bytes: 128, required: true, multiline: false,
    });
    if (!/^[A-Za-z0-9_.:-]+$/.test(toolCallId)) throw new Error(`${label} tool call ID is invalid`);
    return {
      role: "tool",
      content: boundedString(value.content, `${label} content`, { chars: MAX_CONTENT_CHARS, bytes: MAX_CONTENT_BYTES }),
      tool_call_id: toolCallId,
    };
  }
  exactKeys(value, ["role", "content"], label);
  return {
    role: value.role,
    content: boundedString(value.content, `${label} content`, { chars: MAX_CONTENT_CHARS, bytes: MAX_CONTENT_BYTES }),
  };
}

function validateOrdering(history, minimumSpan = 2) {
  let systemCount = 0;
  while (history[systemCount]?.role === "system") systemCount += 1;
  if (systemCount > MAX_SYSTEM_MESSAGES) throw new Error("Chat has too many leading system messages");
  if (history.slice(systemCount).some((message) => message.role === "system")) {
    throw new Error("System messages must precede the compacted conversation span");
  }
  if (history.length - systemCount < minimumSpan) throw new Error("Chat is too short to compact");

  for (let index = systemCount; index < history.length; index += 1) {
    const message = history[index];
    if (message.role === "tool") throw new Error("Tool result is missing its assistant tool call");
    if (!message.tool_calls) continue;
    for (const toolCall of message.tool_calls) {
      index += 1;
      const result = history[index];
      if (!result || result.role !== "tool" || result.tool_call_id !== toolCall.id) {
        throw new Error("Assistant tool calls and tool results must remain adjacent and ordered");
      }
    }
  }
  return systemCount;
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const entries = ownKeys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  return `{${entries.join(",")}}`;
}

function canonicalBytes(value) {
  return encoder.encode(canonicalStringify(value));
}

function toBase64(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    output += alphabet[a >> 2];
    output += alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)];
    output += b === undefined ? "=" : alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)];
    output += c === undefined ? "=" : alphabet[c & 63];
  }
  return output;
}

function fromBase64(value) {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Compaction backup encoding is invalid");
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = [];
  for (let index = 0; index < value.length; index += 4) {
    const chunk = value.slice(index, index + 4);
    const a = alphabet.indexOf(chunk[0]);
    const b = alphabet.indexOf(chunk[1]);
    const c = chunk[2] === "=" ? 0 : alphabet.indexOf(chunk[2]);
    const d = chunk[3] === "=" ? 0 : alphabet.indexOf(chunk[3]);
    bytes.push((a << 2) | (b >> 4));
    if (chunk[2] !== "=") bytes.push(((b & 15) << 4) | (c >> 2));
    if (chunk[3] !== "=") bytes.push(((c & 3) << 6) | d);
  }
  return Uint8Array.from(bytes);
}

export async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error("SHA-256 is unavailable");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function normalizeHistoryWithMinimum(value, minimumSpan) {
  if (!Array.isArray(value) || value.length > MAX_MESSAGES) throw new Error("Chat history is invalid or too large");
  const history = value.map(normalizeMessage);
  const spanStart = validateOrdering(history, minimumSpan);
  const bytes = canonicalBytes(history);
  if (bytes.byteLength > MAX_HISTORY_BYTES) throw new Error("Chat history is too large");
  return { history, spanStart, bytes };
}

export function normalizeHistory(value) {
  return normalizeHistoryWithMinimum(value, 2);
}

export function inspectHistory(value) {
  return normalizeHistoryWithMinimum(value, 0);
}

function normalizeSummary(value) {
  return boundedString(value, "Compaction summary", {
    chars: MAX_SUMMARY_CHARS,
    bytes: MAX_SUMMARY_BYTES,
    required: true,
  });
}

function validContextId(value) {
  return typeof value === "string" && value.length <= MAX_CONTEXT_ID && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

function abortError() {
  const error = new Error("Chat compaction was aborted");
  error.name = "AbortError";
  return error;
}

function conflictError() {
  const error = new Error("Chat history changed while compaction was in progress; newer history was preserved");
  error.name = "CompactionConflictError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function keyFor(prefix, contextId) {
  if (!validContextId(contextId)) throw new Error("Chat context ID is invalid");
  return `${prefix}${contextId}`;
}

function parseCanonicalBackup(value) {
  const json = decoder.decode(fromBase64(value));
  return JSON.parse(json);
}

function cloneHistory(history) {
  return JSON.parse(canonicalStringify(history));
}

function buildResult(history, spanStart, summary) {
  return [
    ...history.slice(0, spanStart).map((message) => ({ ...message })),
    { role: "assistant", content: summary },
  ];
}

function normalizeJournalShape(value) {
  exactKeys(value, [
    "version", "context_id", "phase", "source_count", "source_checksum",
    "backup_utf8_b64", "span_start", "span_end", "result_count",
    "result_checksum", "result_utf8_b64",
  ], "Compaction journal");
  if (value.version !== JOURNAL_VERSION || !validContextId(value.context_id) || !JOURNAL_PHASES.has(value.phase)) {
    throw new Error("Compaction journal identity is invalid");
  }
  if (!Number.isInteger(value.source_count) || value.source_count < 2 || value.source_count > MAX_MESSAGES) {
    throw new Error("Compaction journal source count is invalid");
  }
  if (!/^[0-9a-f]{64}$/.test(value.source_checksum) || typeof value.backup_utf8_b64 !== "string") {
    throw new Error("Compaction journal backup is invalid");
  }
  if (!Number.isInteger(value.span_start) || !Number.isInteger(value.span_end) || value.span_end !== value.source_count || value.span_start < 0 || value.span_start >= value.span_end) {
    throw new Error("Compaction journal span is invalid");
  }
  const hasResult = value.phase === "prepared" || value.phase === "committed";
  if (hasResult) {
    if (!Number.isInteger(value.result_count) || value.result_count !== value.span_start + 1 || !/^[0-9a-f]{64}$/.test(value.result_checksum) || typeof value.result_utf8_b64 !== "string") {
      throw new Error("Compaction journal result is invalid");
    }
  } else if (value.result_count !== 0 || value.result_checksum !== "" || value.result_utf8_b64 !== "") {
    throw new Error("Compaction journal has a premature result");
  }
  return { ...value };
}

async function validateJournal(raw, expectedContextId) {
  if (typeof raw !== "string" || encoder.encode(raw).byteLength > MAX_JOURNAL_BYTES) {
    throw new Error("Compaction journal is too large");
  }
  const journal = normalizeJournalShape(JSON.parse(raw));
  if (journal.context_id !== expectedContextId) throw new Error("Compaction journal context mismatch");
  const sourceBytes = fromBase64(journal.backup_utf8_b64);
  if (await sha256Hex(sourceBytes) !== journal.source_checksum) throw new Error("Compaction backup checksum mismatch");
  const normalized = normalizeHistory(parseCanonicalBackup(journal.backup_utf8_b64));
  if (normalized.history.length !== journal.source_count || normalized.spanStart !== journal.span_start) {
    throw new Error("Compaction backup metadata mismatch");
  }
  let result = null;
  if (journal.phase === "prepared" || journal.phase === "committed") {
    const resultBytes = fromBase64(journal.result_utf8_b64);
    if (await sha256Hex(resultBytes) !== journal.result_checksum) throw new Error("Compaction result checksum mismatch");
    result = normalizeHistoryForResult(parseCanonicalBackup(journal.result_utf8_b64));
    if (result.length !== journal.result_count) throw new Error("Compaction result metadata mismatch");
  }
  return { journal, source: normalized.history, result };
}

function normalizeHistoryForResult(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SYSTEM_MESSAGES + 1) {
    throw new Error("Compaction result is invalid");
  }
  const result = value.map(normalizeMessage);
  const last = result.at(-1);
  if (last.role !== "assistant" || !last.content.trim() || Object.hasOwn(last, "tool_calls")) {
    throw new Error("Compaction result must end with exactly one assistant summary message");
  }
  if (result.slice(0, -1).some((message) => message.role !== "system")) {
    throw new Error("Compaction result ordering is invalid");
  }
  if (canonicalBytes(result).byteLength > MAX_HISTORY_BYTES) throw new Error("Compaction result is too large");
  return result;
}

export function createCompactionRuntime({
  storage = globalThis.localStorage,
  historyAdapter,
  summarizer,
  keyPrefix = DEFAULT_KEY_PREFIX,
  hooks = {},
} = {}) {
  if (!storage || !["getItem", "setItem", "removeItem"].every((name) => typeof storage[name] === "function")) {
    throw new Error("Compaction journal storage is unavailable");
  }
  if (!historyAdapter || typeof historyAdapter.read !== "function" || typeof historyAdapter.write !== "function") {
    throw new Error("Compaction history adapter is invalid");
  }
  if (typeof summarizer !== "function") throw new Error("Compaction summarizer is invalid");
  let running = runningByStorage.get(storage);
  if (!running) {
    running = new Set();
    runningByStorage.set(storage, running);
  }

  const writeJournal = (key, journal) => {
    const serialized = canonicalStringify(journal);
    if (encoder.encode(serialized).byteLength > MAX_JOURNAL_BYTES) throw new Error("Compaction journal is too large");
    storage.setItem(key, serialized);
  };

  const removeJournal = (key) => storage.removeItem(key);
  const phaseHook = async (phase, detail) => {
    if (typeof hooks.onPhase === "function") await hooks.onPhase(phase, detail);
  };

  async function recover(contextId) {
    const key = keyFor(keyPrefix, contextId);
    if (running.has(key)) throw new Error("Chat compaction is already running for this context");
    running.add(key);
    try {
      const raw = storage.getItem(key);
      if (raw === null) return { ok: true, action: "none" };
      let validated;
      try {
        validated = await validateJournal(raw, contextId);
      } catch (error) {
        removeJournal(key);
        return { ok: false, action: "discarded-corrupt", error: error instanceof Error ? error.message : "Compaction journal is corrupt" };
      }
      const { journal, source, result } = validated;
      if (journal.phase === "backup" || journal.phase === "summarizing") {
        removeJournal(key);
        return { ok: true, action: "discarded-stale" };
      }

      let current = null;
      let currentChecksum = "";
      try {
        current = inspectHistory(await historyAdapter.read(contextId)).history;
        currentChecksum = await sha256Hex(canonicalBytes(current));
      } catch (_error) {
        await historyAdapter.write(contextId, cloneHistory(source));
        removeJournal(key);
        return { ok: true, action: "restored", history: cloneHistory(source) };
      }

      if (currentChecksum === journal.result_checksum) {
        removeJournal(key);
        return { ok: true, action: "finalized", history: cloneHistory(current) };
      }
      if (currentChecksum !== journal.source_checksum) {
        removeJournal(key);
        return { ok: false, action: "discarded-conflict", history: cloneHistory(current) };
      }

      if (journal.phase === "committed") {
        removeJournal(key);
        return { ok: true, action: "discarded-rolled-back", history: cloneHistory(current) };
      }

      try {
        await historyAdapter.write(contextId, cloneHistory(result));
        const committed = { ...journal, phase: "committed" };
        writeJournal(key, committed);
        removeJournal(key);
        return { ok: true, action: "resumed", history: cloneHistory(result) };
      } catch (_error) {
        await historyAdapter.write(contextId, cloneHistory(source));
        removeJournal(key);
        return { ok: true, action: "restored", history: cloneHistory(source) };
      }
    } finally {
      running.delete(key);
    }
  }

  async function compact(contextId, { signal } = {}) {
    const key = keyFor(keyPrefix, contextId);
    if (running.has(key) || storage.getItem(key) !== null) {
      throw new Error("Chat compaction is already in progress or requires recovery");
    }
    running.add(key);
    let source = null;
    let mutationAttempted = false;
    try {
      throwIfAborted(signal);
      const normalized = normalizeHistory(await historyAdapter.read(contextId));
      source = normalized.history;
      const sourceBytes = normalized.bytes;
      const sourceChecksum = await sha256Hex(sourceBytes);
      let journal = {
        version: JOURNAL_VERSION,
        context_id: contextId,
        phase: "backup",
        source_count: source.length,
        source_checksum: sourceChecksum,
        backup_utf8_b64: toBase64(sourceBytes),
        span_start: normalized.spanStart,
        span_end: source.length,
        result_count: 0,
        result_checksum: "",
        result_utf8_b64: "",
      };
      writeJournal(key, journal);
      await phaseHook("backup", { contextId, sourceCount: source.length, sourceChecksum });
      throwIfAborted(signal);

      journal = { ...journal, phase: "summarizing" };
      writeJournal(key, journal);
      await phaseHook("summarizing", { contextId });
      const summary = normalizeSummary(await summarizer({
        contextId,
        history: cloneHistory(source.slice(normalized.spanStart)),
        signal,
      }));
      throwIfAborted(signal);

      const result = normalizeHistoryForResult(buildResult(source, normalized.spanStart, summary));
      const resultBytes = canonicalBytes(result);
      const resultChecksum = await sha256Hex(resultBytes);
      journal = {
        ...journal,
        phase: "prepared",
        result_count: result.length,
        result_checksum: resultChecksum,
        result_utf8_b64: toBase64(resultBytes),
      };
      writeJournal(key, journal);
      await phaseHook("prepared", { contextId, resultCount: result.length, resultChecksum });
      throwIfAborted(signal);

      let currentChecksum = "";
      try {
        const current = inspectHistory(await historyAdapter.read(contextId)).history;
        currentChecksum = await sha256Hex(canonicalBytes(current));
      } catch (_error) {
        throw conflictError();
      }
      if (currentChecksum !== sourceChecksum) throw conflictError();
      throwIfAborted(signal);

      mutationAttempted = true;
      await historyAdapter.write(contextId, cloneHistory(result));
      await phaseHook("history-written", { contextId });
      throwIfAborted(signal);

      journal = { ...journal, phase: "committed" };
      writeJournal(key, journal);
      await phaseHook("committed", { contextId });
      removeJournal(key);
      return {
        ok: true,
        history: cloneHistory(result),
        sourceCount: source.length,
        resultCount: result.length,
        sourceChecksum,
        resultChecksum,
      };
    } catch (error) {
      if (source && mutationAttempted) await historyAdapter.write(contextId, cloneHistory(source));
      try { removeJournal(key); } catch (_cleanupError) { /* recovery validates the retained backup */ }
      throw error;
    } finally {
      running.delete(key);
    }
  }

  return Object.freeze({ compact, recover, journalKey: (contextId) => keyFor(keyPrefix, contextId) });
}
