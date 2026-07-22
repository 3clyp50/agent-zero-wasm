const CONTROL_VERSION = 1;

export const RUNTIME_CONTROL_LIMITS = Object.freeze({
  contexts: 256,
  queueItemsPerContext: 64,
  queueTextChars: 32_000,
  queueTextBytes: 64_000,
  attachmentsPerItem: 32,
  attachmentNameBytes: 240,
  attachmentPathBytes: 1024,
  attachmentPathSegments: 32,
  persistedBytes: 1_048_576,
  sessionUploadFiles: 64,
  sessionUploadFileBytes: 16 * 1024 * 1024,
  sessionUploadTotalBytes: 64 * 1024 * 1024,
});

export const RUNTIME_CONTROL_STORAGE_KEY =
  "agent-zero-wasm:runtime-control:v1";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const encoder = new TextEncoder();

const API_INPUT_KEYS = Object.freeze({
  "/pause": ["context", "paused"],
  "/nudge": ["context", "ctxid", "turn_id"],
  "/message_queue_add": ["context", "text", "attachments", "item_id"],
  "/message_queue_remove": ["context", "item_id"],
  "/message_queue_send": ["context", "item_id", "send_all"],
  "/history_get": ["context"],
  "/ctx_window_get": ["context", "text"],
  "/chat_export": ["ctxid"],
  "/chat_load": ["chats"],
  "/chat_reset": ["context"],
});

export class RuntimeControlError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RuntimeControlError";
    this.status = status;
  }
}

export class TurnCancelledError extends Error {
  constructor(message = "The active provider turn was nudged") {
    super(message);
    this.name = "AbortError";
    this.code = "turn_cancelled";
  }
}

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

function assertExactKeys(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeControlError(label + " must be an object");
  }
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new RuntimeControlError(label + " contains unsupported field: " + key);
    }
  }
}

function safeId(value, label) {
  const result = String(value || "").trim();
  if (!SAFE_ID.test(result)) {
    throw new RuntimeControlError(label + " is invalid");
  }
  return result;
}

function safeFilename(value) {
  const filename = String(value || "").trim();
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(filename) ||
    byteLength(filename) > RUNTIME_CONTROL_LIMITS.attachmentNameBytes
  ) {
    throw new RuntimeControlError("Attachment filename is invalid");
  }
  return filename;
}

function safeRelativePath(value, filename = "") {
  const path = String(value || "").trim();
  const segments = path.split("/");
  if (
    !path
    || path.startsWith("/")
    || path.startsWith("\\")
    || /^[A-Za-z]:[\\/]/.test(path)
    || path.includes("\\")
    || /[\u0000-\u001f\u007f]/.test(path)
    || byteLength(path) > RUNTIME_CONTROL_LIMITS.attachmentPathBytes
    || segments.length > RUNTIME_CONTROL_LIMITS.attachmentPathSegments
    || segments.some((segment) => (
      !segment || segment === "." || segment === ".."
      || byteLength(segment) > RUNTIME_CONTROL_LIMITS.attachmentNameBytes
    ))
  ) throw new RuntimeControlError("Attachment relative path is invalid");
  if (filename && segments.at(-1) !== filename) {
    throw new RuntimeControlError("Attachment relative path does not match its filename");
  }
  return segments.join("/");
}

function safeText(value) {
  const text = String(value == null ? "" : value).trim();
  if (
    text.length > RUNTIME_CONTROL_LIMITS.queueTextChars ||
    byteLength(text) > RUNTIME_CONTROL_LIMITS.queueTextBytes
  ) {
    throw new RuntimeControlError("Queued message is too large", 413);
  }
  return text;
}

function safeAttachments(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new RuntimeControlError("attachments must be an array");
  }
  if (value.length > RUNTIME_CONTROL_LIMITS.attachmentsPerItem) {
    throw new RuntimeControlError("Too many queued attachments", 413);
  }
  return value.map((entry) => {
    if (typeof entry === "string") return safeFilename(entry);
    if (entry && typeof entry === "object") {
      return safeFilename(entry.filename || entry.name);
    }
    throw new RuntimeControlError("Attachment filename is invalid");
  });
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function emptyEnvelope() {
  return { version: CONTROL_VERSION, contexts: [] };
}

function normalizeQueueItem(value, seenIds) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeControlError("Invalid queued message");
  }
  assertExactKeys(value, ["id", "seq", "text", "attachments"], "Queued message");
  const id = safeId(value.id, "Queue item id");
  if (seenIds.has(id)) throw new RuntimeControlError("Duplicate queue item id");
  seenIds.add(id);
  const seq = Number(value.seq);
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > 1_000_000_000) {
    throw new RuntimeControlError("Queue sequence is invalid");
  }
  const text = safeText(value.text);
  const attachments = safeAttachments(value.attachments);
  if (!text && !attachments.length) {
    throw new RuntimeControlError("Queued message is empty");
  }
  return { id, seq, text, attachments };
}

function normalizeEnvelope(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeControlError("Invalid runtime control state");
  }
  assertExactKeys(value, ["version", "contexts"], "Runtime control state");
  if (value.version !== CONTROL_VERSION) {
    throw new RuntimeControlError("Unsupported runtime control state version");
  }
  if (!Array.isArray(value.contexts)) {
    throw new RuntimeControlError("Invalid runtime control contexts");
  }
  if (value.contexts.length > RUNTIME_CONTROL_LIMITS.contexts) {
    throw new RuntimeControlError("Too many persisted chat contexts", 413);
  }

  const contextIds = new Set();
  const contexts = value.contexts.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RuntimeControlError("Invalid runtime control context");
    }
    assertExactKeys(entry, ["id", "next_seq", "queue"], "Runtime control context");
    const id = safeId(entry.id, "Context id");
    if (contextIds.has(id)) throw new RuntimeControlError("Duplicate context id");
    contextIds.add(id);
    if (!Array.isArray(entry.queue)) {
      throw new RuntimeControlError("Invalid message queue");
    }
    if (entry.queue.length > RUNTIME_CONTROL_LIMITS.queueItemsPerContext) {
      throw new RuntimeControlError("Message queue is full", 413);
    }
    const seenIds = new Set();
    const queue = entry.queue
      .map((item) => normalizeQueueItem(item, seenIds))
      .sort((left, right) => left.seq - right.seq);
    const nextSeq = Number(entry.next_seq);
    const maxSeq = queue.reduce((maximum, item) => Math.max(maximum, item.seq), 0);
    if (
      !Number.isSafeInteger(nextSeq) ||
      nextSeq < maxSeq + 1 ||
      nextSeq > 1_000_000_001
    ) {
      throw new RuntimeControlError("Next queue sequence is invalid");
    }
    return { id, next_seq: nextSeq, queue };
  });
  return { version: CONTROL_VERSION, contexts };
}

function asBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  throw new RuntimeControlError("Upload content must be binary");
}

function splitFilename(filename) {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return [filename, ""];
  return [filename.slice(0, dot), filename.slice(dot)];
}

function makeCancellationPromise(turn, entry) {
  return new Promise((_resolve, reject) => {
    entry.reject = reject;
    turn.cancellations.add(entry);
  });
}

/**
 * Browser-realm control lane for operations that must stay responsive while
 * Pyodide is awaiting a provider. Only bounded public queue metadata is
 * persisted. Queued file bytes intentionally remain session-only.
 */
export class RuntimeControlPlane {
  constructor({
    storage = globalThis.localStorage,
    storageKey = RUNTIME_CONTROL_STORAGE_KEY,
    randomId = () => crypto.randomUUID(),
  } = {}) {
    this.storage = storage;
    this.storageKey = storageKey;
    this.randomId = randomId;
    this.envelope = emptyEnvelope();
    this.reservations = new Map();
    this.uploads = new Map();
    this.uploadBytes = 0;
    this.activeTurn = null;
    this.#load();
  }

  #load() {
    let raw = null;
    try {
      raw = this.storage?.getItem(this.storageKey);
      if (!raw) return;
      if (byteLength(raw) > RUNTIME_CONTROL_LIMITS.persistedBytes) {
        throw new RuntimeControlError("Persisted runtime control state is too large");
      }
      this.envelope = normalizeEnvelope(JSON.parse(raw));
    } catch (_error) {
      this.envelope = emptyEnvelope();
      try {
        this.storage?.removeItem(this.storageKey);
      } catch (_ignored) {
        // A disabled storage backend is equivalent to session-only operation.
      }
    }
  }

  #persist() {
    const raw = JSON.stringify(this.envelope);
    if (byteLength(raw) > RUNTIME_CONTROL_LIMITS.persistedBytes) {
      throw new RuntimeControlError("Runtime control state is too large", 413);
    }
    try {
      this.storage?.setItem(this.storageKey, raw);
    } catch (_ignored) {
      // Keep the feature usable as session state when browser storage is disabled.
    }
  }

  #context(context, create = false) {
    const id = safeId(context, "Context id");
    let record = this.envelope.contexts.find((entry) => entry.id === id);
    if (!record && create) {
      if (this.envelope.contexts.length >= RUNTIME_CONTROL_LIMITS.contexts) {
        throw new RuntimeControlError("Too many chat contexts", 413);
      }
      record = { id, next_seq: 1, queue: [] };
      this.envelope.contexts.push(record);
    }
    return record;
  }

  queue(context) {
    return clone(this.#context(context)?.queue || []);
  }

  queueAdd({ context, text = "", attachments = [], item_id: itemId = "" }) {
    const record = this.#context(context, true);
    const normalizedText = safeText(text);
    const normalizedAttachments = safeAttachments(attachments);
    if (!normalizedText && !normalizedAttachments.length) {
      throw new RuntimeControlError("Queued message is empty");
    }
    const id = itemId ? safeId(itemId, "Queue item id") : safeId("q-" + this.randomId(), "Queue item id");
    const existing = record.queue.find((item) => item.id === id);
    if (existing) {
      if (
        existing.text !== normalizedText ||
        JSON.stringify(existing.attachments) !== JSON.stringify(normalizedAttachments)
      ) {
        throw new RuntimeControlError("Queue item id already exists", 409);
      }
      return { ok: true, item_id: id, queue_length: record.queue.length };
    }
    if (record.queue.length >= RUNTIME_CONTROL_LIMITS.queueItemsPerContext) {
      throw new RuntimeControlError("Message queue is full", 413);
    }
    record.queue.push({
      id,
      seq: record.next_seq,
      text: normalizedText,
      attachments: normalizedAttachments,
    });
    record.next_seq += 1;
    this.#persist();
    return { ok: true, item_id: id, queue_length: record.queue.length };
  }

  queueRemove({ context, item_id: itemId = "" }) {
    const record = this.#context(context);
    if (!record) return { ok: true, remaining: 0 };
    const before = record.queue.flatMap((item) => item.attachments);
    if (!itemId) {
      record.queue = [];
    } else {
      const id = safeId(itemId, "Queue item id");
      record.queue = record.queue.filter((item) => item.id !== id);
    }
    this.releaseUnreferencedUploads(before);
    this.#persist();
    return { ok: true, remaining: record.queue.length };
  }

  reserveQueue({ context, item_id: itemId = "", send_all: sendAll = false }) {
    const record = this.#context(context);
    if (!record || !record.queue.length) {
      throw new RuntimeControlError("No queued messages", 404);
    }
    const reservedIds = new Set(
      [...this.reservations.values()].flatMap((reservation) => reservation.items.map((item) => item.id)),
    );
    let items;
    if (sendAll) {
      items = record.queue.filter((item) => !reservedIds.has(item.id));
    } else {
      const id = itemId ? safeId(itemId, "Queue item id") : record.queue[0].id;
      items = record.queue.filter((item) => item.id === id && !reservedIds.has(item.id));
    }
    if (!items.length) throw new RuntimeControlError("Queued message is already sending", 409);
    const token = safeId("r-" + this.randomId(), "Reservation id");
    this.reservations.set(token, { context: record.id, items: clone(items) });
    return { token, context: record.id, items: clone(items) };
  }

  commitQueue(token) {
    const id = safeId(token, "Reservation id");
    const reservation = this.reservations.get(id);
    if (!reservation) return false;
    const record = this.#context(reservation.context);
    const ids = new Set(reservation.items.map((item) => item.id));
    if (record) record.queue = record.queue.filter((item) => !ids.has(item.id));
    this.reservations.delete(id);
    this.releaseUnreferencedUploads(
      reservation.items.flatMap((item) => item.attachments),
    );
    this.#persist();
    return true;
  }

  rollbackQueue(token) {
    const id = safeId(token, "Reservation id");
    return this.reservations.delete(id);
  }

  removeContext(context) {
    const id = safeId(context, "Context id");
    const removed = this.#context(id)?.queue.flatMap((item) => item.attachments) || [];
    this.envelope.contexts = this.envelope.contexts.filter((entry) => entry.id !== id);
    for (const [token, reservation] of this.reservations) {
      if (reservation.context === id) this.reservations.delete(token);
    }
    if (this.activeTurn?.context === id) this.nudge(id, this.activeTurn.turn_id);
    this.releaseUnreferencedUploads(removed);
    this.#persist();
  }

  exportQueue(context) {
    const id = safeId(context, "Context id");
    const record = this.#context(id);
    return {
      version: CONTROL_VERSION,
      context: id,
      next_seq: record?.next_seq || 1,
      queue: clone(record?.queue || []),
    };
  }

  importQueue(context, payload) {
    const id = safeId(context, "Context id");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new RuntimeControlError("Invalid imported message queue");
    }
    assertExactKeys(payload, ["version", "context", "next_seq", "queue"], "Imported message queue");
    if (payload.context != null && safeId(payload.context, "Imported context id") !== id) {
      throw new RuntimeControlError("Imported message queue belongs to another context");
    }
    if (payload.version !== CONTROL_VERSION) {
      throw new RuntimeControlError("Unsupported message queue version");
    }
    const normalized = normalizeEnvelope({
      version: CONTROL_VERSION,
      contexts: [{ id, next_seq: payload.next_seq, queue: payload.queue }],
    }).contexts[0];
    const previous = this.#context(id);
    if (previous) Object.assign(previous, normalized);
    else {
      if (this.envelope.contexts.length >= RUNTIME_CONTROL_LIMITS.contexts) {
        throw new RuntimeControlError("Too many chat contexts", 413);
      }
      this.envelope.contexts.push(normalized);
    }
    this.#persist();
    return this.queue(id);
  }

  overlaySnapshot(snapshot) {
    const output = clone(snapshot || {});
    const turn = this.activeTurn;
    if (Array.isArray(output.contexts)) {
      output.contexts = output.contexts.map((context) => ({
        ...context,
        running: Boolean(turn && turn.context === context.id && !turn.nudged),
        paused: Boolean(turn && turn.context === context.id && !turn.nudged && turn.paused),
        message_queue: this.queue(context.id).map((item) => ({
          id: item.id,
          seq: item.seq,
          text: item.text.length > 100 ? item.text.slice(0, 100) + "..." : item.text,
          attachments: item.attachments.map((filename) => (
            this.uploads.get(filename)?.relativePath || safeFilename(filename)
          )),
          attachment_count: item.attachments.length,
        })),
      }));
    }
    if (!turn) {
      output.paused = false;
      output.log_progress = "Waiting for input";
      output.log_progress_active = false;
      return output;
    }
    const matching = output.contexts?.find((context) => context.id === turn.context);
    if (matching) {
      matching.running = !turn.nudged;
      matching.paused = !turn.nudged && turn.paused;
    }
    if (output.context === turn.context) {
      output.paused = !turn.nudged && turn.paused;
      if (turn.nudged) {
        output.log_progress = "Waiting for input";
        output.log_progress_active = false;
      } else if (turn.paused) {
        output.log_progress = "Paused at provider boundary";
        output.log_progress_active = true;
      }
    }
    return output;
  }

  stageUploads(records) {
    if (!Array.isArray(records) || !records.length) {
      throw new RuntimeControlError("At least one upload is required");
    }
    if (records.length > RUNTIME_CONTROL_LIMITS.attachmentsPerItem) {
      throw new RuntimeControlError("Too many uploads", 413);
    }
    if (this.uploads.size + records.length > RUNTIME_CONTROL_LIMITS.sessionUploadFiles) {
      throw new RuntimeControlError("Session upload count limit exceeded", 413);
    }
    const added = [];
    try {
      for (const record of records) {
        const original = safeFilename(record?.filename || record?.name);
        const relativePath = safeRelativePath(record?.relativePath || original, original);
        const data = asBytes(record?.data);
        if (data.byteLength > RUNTIME_CONTROL_LIMITS.sessionUploadFileBytes) {
          throw new RuntimeControlError("Queued upload is too large", 413);
        }
        if (this.uploadBytes + data.byteLength > RUNTIME_CONTROL_LIMITS.sessionUploadTotalBytes) {
          throw new RuntimeControlError("Session upload byte limit exceeded", 413);
        }
        const [stem, extension] = splitFilename(original);
        let filename = original;
        let suffix = 1;
        while (this.uploads.has(filename)) {
          filename = safeFilename(stem + "-" + suffix + extension);
          suffix += 1;
        }
        this.uploads.set(filename, {
          filename: original,
          relativePath,
          mimeType: String(record?.mimeType || "application/octet-stream").slice(0, 127),
          data,
        });
        this.uploadBytes += data.byteLength;
        added.push(filename);
      }
    } catch (error) {
      this.releaseUploads(added);
      throw error;
    }
    return added;
  }

  uploadRecords(filenames) {
    return safeAttachments(filenames).map((filename) => {
      const record = this.uploads.get(filename);
      if (!record) {
        throw new RuntimeControlError(
          "Queued upload bytes are no longer available in this browser session",
          409,
        );
      }
      return {
        filename: record.filename,
        relativePath: record.relativePath,
        mimeType: record.mimeType,
        data: new Uint8Array(record.data),
      };
    });
  }

  releaseUploads(filenames) {
    for (const filename of filenames || []) {
      const record = this.uploads.get(filename);
      if (!record) continue;
      this.uploadBytes -= record.data.byteLength;
      this.uploads.delete(filename);
    }
  }

  releaseUnreferencedUploads(filenames) {
    const referenced = new Set(
      this.envelope.contexts.flatMap((context) => (
        context.queue.flatMap((item) => item.attachments)
      )),
    );
    this.releaseUploads((filenames || []).filter((filename) => !referenced.has(filename)));
  }

  beginTurn(context, turnId) {
    const next = {
      context: safeId(context, "Context id"),
      turn_id: safeId(turnId, "Turn id"),
      paused: false,
      nudged: false,
      cancellations: new Set(),
      resumeWaiters: new Set(),
    };
    if (this.activeTurn) {
      if (
        this.activeTurn.context === next.context &&
        this.activeTurn.turn_id === next.turn_id
      ) return this.turnState();
      throw new RuntimeControlError("Another provider turn is active", 409);
    }
    this.activeTurn = next;
    return this.turnState();
  }

  turnState() {
    const turn = this.activeTurn;
    if (!turn) return null;
    return {
      context: turn.context,
      turn_id: turn.turn_id,
      paused: turn.paused,
      nudged: turn.nudged,
    };
  }

  pause(context, paused) {
    const id = safeId(context, "Context id");
    const turn = this.activeTurn;
    if (!turn || turn.context !== id || turn.nudged) {
      throw new RuntimeControlError("No active provider turn for this context", 409);
    }
    turn.paused = Boolean(paused);
    if (!turn.paused) {
      for (const resolve of turn.resumeWaiters) resolve();
      turn.resumeWaiters.clear();
    }
    return { ok: true, paused: turn.paused, active: true };
  }

  nudge(context, turnId = "") {
    const id = safeId(context, "Context id");
    const turn = this.activeTurn;
    if (
      !turn ||
      turn.context !== id ||
      (turnId && turn.turn_id !== safeId(turnId, "Turn id"))
    ) {
      throw new RuntimeControlError("No matching active provider turn", 409);
    }
    const continuationQueued = !turn.nudged;
    if (continuationQueued) {
      turn.nudged = true;
      turn.paused = false;
      for (const resolve of turn.resumeWaiters) resolve();
      turn.resumeWaiters.clear();
      for (const entry of turn.cancellations) {
        entry.reject(new TurnCancelledError());
      }
      turn.cancellations.clear();
    }
    return {
      ok: true,
      context: id,
      turn_id: turn.turn_id,
      nudged: true,
      continuation_queued: continuationQueued,
    };
  }

  finishTurn(context, turnId) {
    const id = safeId(context, "Context id");
    const turn = this.activeTurn;
    if (!turn || turn.context !== id || turn.turn_id !== safeId(turnId, "Turn id")) {
      return false;
    }
    for (const resolve of turn.resumeWaiters) resolve();
    for (const entry of turn.cancellations) {
      entry.reject(new TurnCancelledError("The provider turn ended"));
    }
    this.activeTurn = null;
    return true;
  }

  async runProvider({ context, turn_id: turnId }, operation) {
    const id = safeId(context, "Context id");
    const safeTurnId = safeId(turnId, "Turn id");
    const turn = this.activeTurn;
    if (!turn || turn.context !== id || turn.turn_id !== safeTurnId || turn.nudged) {
      throw new TurnCancelledError("Provider reply belongs to an inactive turn");
    }
    if (typeof operation !== "function") {
      throw new RuntimeControlError("Provider operation is required");
    }

    const cancellationEntry = { reject: null };
    const cancellation = makeCancellationPromise(turn, cancellationEntry);
    const waitUntilRunnable = async () => {
      while (turn.paused && !turn.nudged) {
        const resumed = new Promise((resolve) => turn.resumeWaiters.add(resolve));
        await Promise.race([resumed, cancellation]);
      }
      if (this.activeTurn !== turn || turn.nudged) throw new TurnCancelledError();
    };

    try {
      await waitUntilRunnable();
      const result = await Promise.race([
        Promise.resolve().then(operation),
        cancellation,
      ]);
      await waitUntilRunnable();
      return result;
    } finally {
      turn.cancellations.delete(cancellationEntry);
    }
  }
}

export function validateRuntimeControlEnvelope(value) {
  return clone(normalizeEnvelope(value));
}

export function validateRuntimeControlRequest(endpoint, input) {
  const path = String(endpoint || "");
  const allowed = API_INPUT_KEYS[path];
  if (!allowed) throw new RuntimeControlError("Unsupported control endpoint", 404);
  assertExactKeys(input, allowed, "Request body");
  const output = clone(input);

  if (path === "/nudge") {
    if (Boolean(output.context) === Boolean(output.ctxid)) {
      throw new RuntimeControlError("nudge requires exactly one context field");
    }
    output.context = safeId(output.context || output.ctxid, "Context id");
    delete output.ctxid;
    if (output.turn_id) output.turn_id = safeId(output.turn_id, "Turn id");
    return output;
  }
  if (path === "/chat_export") {
    output.ctxid = safeId(output.ctxid, "Context id");
    return output;
  }
  if (path === "/chat_load") {
    if (!Array.isArray(output.chats) || !output.chats.length || output.chats.length > 32) {
      throw new RuntimeControlError("chats must contain 1 to 32 exports");
    }
    let total = 0;
    output.chats = output.chats.map((entry) => {
      if (typeof entry !== "string") throw new RuntimeControlError("Each chat export must be text");
      total += byteLength(entry);
      if (total > 4 * 1024 * 1024) {
        throw new RuntimeControlError("Imported chats are too large", 413);
      }
      return entry;
    });
    return output;
  }

  output.context = safeId(output.context, "Context id");
  if (path === "/pause") {
    if (typeof output.paused !== "boolean") {
      throw new RuntimeControlError("paused must be boolean");
    }
  } else if (path === "/message_queue_add") {
    output.text = safeText(output.text);
    output.attachments = safeAttachments(output.attachments);
    if (!output.text && !output.attachments.length) {
      throw new RuntimeControlError("Queued message is empty");
    }
    if (output.item_id) output.item_id = safeId(output.item_id, "Queue item id");
  } else if (path === "/message_queue_remove") {
    if (output.item_id) output.item_id = safeId(output.item_id, "Queue item id");
  } else if (path === "/message_queue_send") {
    if (output.item_id) output.item_id = safeId(output.item_id, "Queue item id");
    if (output.send_all != null && typeof output.send_all !== "boolean") {
      throw new RuntimeControlError("send_all must be boolean");
    }
  } else if (path === "/ctx_window_get" && output.text != null) {
    output.text = safeText(output.text);
  }
  return output;
}
