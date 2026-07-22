export const TASK_BROWSER_LIMITATION =
  "Scheduled work runs only while this browser page is open and available; there is no daemon or background guarantee.";
export const TASK_STORAGE_KEY = "agent-zero-wasm:tasks";
export const TASK_STORAGE_VERSION = 1;
export const TASK_ENDPOINT = "wasm/tasks";
export const MAX_TASKS = 128;

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_STORAGE_BYTES = 512 * 1024;
const MAX_NAME = 160;
const MAX_PROMPT = 16 * 1024;
const MAX_PLAN_ITEMS = 256;
const MAX_RECONCILE_RUNS = 32;
const STALE_RUNNING_MS = 15 * 60 * 1000;
const VALID_TYPES = new Set(["scheduled", "planned"]);
const VALID_STATES = new Set(["idle", "running", "disabled", "error"]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const META_IDS = new Set(["__proto__", "prototype", "constructor"]);
const SECRET_KEYS = new Set([
  "auth", "apikey", "apitoken", "apisecret", "authorization", "bearer",
  "bearertoken", "clientsecret", "cookie", "credential", "credentials",
  "password", "passwd", "privatekey", "refreshtoken", "secret", "session",
  "sessionid", "setcookie", "token", "accesstoken",
]);
const CREDENTIAL_TEXT = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~-]{12,}|\b(?:api[_-]?key|api[_-]?token|client[_-]?secret|password|private[_-]?key|secret|token)\s*[:=]\s*\S{8,})/i;

export const TASK_PUBLIC_FIELDS = Object.freeze([
  "uuid", "name", "type", "state", "prompt", "schedule", "plan",
  "created_at", "updated_at", "next_run", "last_run", "last_result",
  "running_since", "active_run_id", "active_scheduled_for", "active_manual",
  "last_scheduled_for",
]);

export const TASK_BROWSER_CAPABILITIES = Object.freeze({
  persistence: "browser-local",
  scheduled: true,
  planned: true,
  adhoc_external_token: false,
  background_daemon: false,
  reconcile_trigger: "explicit-startup-or-visibility-call",
  limitation: TASK_BROWSER_LIMITATION,
});

export class TaskRuntimeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function utf8Bytes(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function exactKeys(value, allowed, message = "Request contains unsupported fields.") {
  if (!plainObject(value)) throw new TaskRuntimeError(400, "Request body must be an object.");
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TaskRuntimeError(400, message);
  }
}

function assertSafeTree(value, maximum = MAX_REQUEST_BYTES) {
  let encoded;
  try { encoded = JSON.stringify(value); } catch (_error) {
    throw new TaskRuntimeError(400, "Request body is invalid.");
  }
  if (utf8Bytes(encoded) > maximum) throw new TaskRuntimeError(413, "Request body is too large.");
  const seen = new WeakSet();
  let nodes = 0;
  const visit = (item, depth = 0) => {
    if (!item || typeof item !== "object") return;
    if (depth > 10 || ++nodes > 4096) throw new TaskRuntimeError(413, "Request body is too large.");
    if (seen.has(item) || (!plainObject(item) && !Array.isArray(item))) {
      throw new TaskRuntimeError(400, "Request body is invalid.");
    }
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (SECRET_KEYS.has(normalized)) {
        throw new TaskRuntimeError(400, "Credential fields are not supported.");
      }
      visit(child, depth + 1);
    }
    seen.delete(item);
  };
  visit(value);
}

function cleanId(value, label = "Task ID") {
  if (typeof value !== "string" || !SAFE_ID.test(value) || META_IDS.has(value.toLowerCase())) {
    throw new TaskRuntimeError(400, `${label} is invalid.`);
  }
  return value;
}

function cleanText(value, maximum, label, { required = false } = {}) {
  if (typeof value !== "string") throw new TaskRuntimeError(400, `${label} must be text.`);
  const text = value.trim();
  if (required && !text) throw new TaskRuntimeError(400, `${label} is required.`);
  if (text.length > maximum || utf8Bytes(text) > maximum * 4 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new TaskRuntimeError(413, `${label} is too large or invalid.`);
  }
  if (CREDENTIAL_TEXT.test(text)) throw new TaskRuntimeError(400, "Credential material is not supported.");
  return text;
}

function isoTime(value, label = "Timestamp") {
  const milliseconds = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(milliseconds)) throw new TaskRuntimeError(400, `${label} is invalid.`);
  return new Date(milliseconds).toISOString();
}

function cleanTimestamp(value, label, { empty = false } = {}) {
  if (empty && (value === "" || value === null || value === undefined)) return "";
  if (typeof value !== "string" || value.length > 40) throw new TaskRuntimeError(400, `${label} is invalid.`);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new TaskRuntimeError(400, `${label} is invalid.`);
  return isoTime(milliseconds);
}

function cleanTimezone(value) {
  const timezone = cleanText(String(value || "UTC"), 96, "Schedule timezone", { required: true });
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0); } catch (_error) {
    throw new TaskRuntimeError(400, "Schedule timezone is invalid.");
  }
  return timezone;
}

const CRON_FIELDS = Object.freeze([
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day", 1, 31],
  ["month", 1, 12],
  ["weekday", 0, 6],
]);

function parseCronField(value, minimum, maximum, label) {
  if (typeof value !== "string" || !value || value.length > 64 || !/^[0-9*,\/-]+$/.test(value)) {
    throw new TaskRuntimeError(400, `Schedule ${label} is invalid.`);
  }
  const selected = new Set();
  for (const part of value.split(",")) {
    const match = part.match(/^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/);
    if (!match) throw new TaskRuntimeError(400, `Schedule ${label} is invalid.`);
    const step = match[2] ? Number(match[2]) : 1;
    if (!Number.isSafeInteger(step) || step < 1 || step > maximum - minimum + 1) {
      throw new TaskRuntimeError(400, `Schedule ${label} is invalid.`);
    }
    let start = minimum;
    let end = maximum;
    if (match[1] !== "*") {
      if (match[1].includes("-")) [start, end] = match[1].split("-").map(Number);
      else start = end = Number(match[1]);
    }
    if (start < minimum || end > maximum || start > end) {
      throw new TaskRuntimeError(400, `Schedule ${label} is invalid.`);
    }
    for (let current = start; current <= end; current += step) selected.add(current);
  }
  if (!selected.size) throw new TaskRuntimeError(400, `Schedule ${label} is invalid.`);
  return selected;
}

export function normalizeSchedule(value) {
  exactKeys(value, new Set(["minute", "hour", "day", "month", "weekday", "timezone"]), "Schedule contains unsupported fields.");
  const schedule = {};
  for (const [field, minimum, maximum] of CRON_FIELDS) {
    const source = value[field] ?? "*";
    parseCronField(source, minimum, maximum, field);
    schedule[field] = source;
  }
  schedule.timezone = cleanTimezone(value.timezone || "UTC");
  return schedule;
}

function normalizePlan(value) {
  exactKeys(value, new Set(["todo", "in_progress", "done"]), "Plan contains unsupported fields.");
  const normalizeList = (items, label) => {
    if (!Array.isArray(items) || items.length > MAX_PLAN_ITEMS) {
      throw new TaskRuntimeError(413, `${label} is too large or invalid.`);
    }
    const normalized = items.map((item) => cleanTimestamp(item, label));
    return [...new Set(normalized)].sort();
  };
  return {
    todo: normalizeList(value.todo || [], "Plan todo"),
    in_progress: cleanTimestamp(value.in_progress, "Plan in-progress timestamp", { empty: true }),
    done: normalizeList(value.done || [], "Plan done"),
  };
}

const formatterCache = new Map();
function zonedParts(milliseconds, timezone) {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric", month: "numeric", day: "numeric", weekday: "short",
      hour: "numeric", minute: "numeric", hourCycle: "h23",
    });
    formatterCache.set(timezone, formatter);
  }
  const values = Object.fromEntries(formatter.formatToParts(milliseconds).map((part) => [part.type, part.value]));
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    minute: Number(values.minute), hour: Number(values.hour), day: Number(values.day),
    month: Number(values.month), weekday: weekdays[values.weekday],
  };
}

function compiledSchedule(schedule) {
  return Object.fromEntries(CRON_FIELDS.map(([field, minimum, maximum]) => [
    field,
    parseCronField(schedule[field], minimum, maximum, field),
  ]));
}

export function nextScheduledRun(scheduleValue, afterValue, { onProbe = null } = {}) {
  const schedule = normalizeSchedule(scheduleValue);
  const fields = compiledSchedule(schedule);
  const after = afterValue instanceof Date ? afterValue.getTime() : Number(afterValue);
  if (!Number.isFinite(after)) throw new TaskRuntimeError(400, "Schedule reference time is invalid.");
  let candidate = Math.floor(after / 60_000) * 60_000 + 60_000;
  const limit = candidate + 2 * 366 * 24 * 60 * 60_000;
  while (candidate <= limit) {
    onProbe?.();
    const parts = zonedParts(candidate, schedule.timezone);
    const dateMatches = fields.month.has(parts.month)
      && fields.day.has(parts.day)
      && fields.weekday.has(parts.weekday);
    if (!dateMatches) {
      const minutesToNextLocalDay = Math.max(1, 24 * 60 - parts.hour * 60 - parts.minute);
      candidate += minutesToNextLocalDay * 60_000;
      continue;
    }
    if (!fields.hour.has(parts.hour)) {
      candidate += Math.max(1, 60 - parts.minute) * 60_000;
      continue;
    }
    if (fields.minute.has(parts.minute)) return isoTime(candidate);
    candidate += 60_000;
  }
  throw new TaskRuntimeError(400, "Schedule has no occurrence within two years.");
}

export function publicTask(task) {
  if (!task) return null;
  return Object.fromEntries(TASK_PUBLIC_FIELDS.map((field) => {
    if (field === "schedule" && task.schedule) return [field, { ...task.schedule }];
    if (field === "plan" && task.plan) {
      return [field, {
        todo: [...task.plan.todo],
        in_progress: task.plan.in_progress,
        done: [...task.plan.done],
      }];
    }
    return [field, task[field]];
  }));
}

function safeRunText(value, failed = false) {
  const fallback = failed ? "Task runner failed in this browser page." : "Task completed in this browser page.";
  try {
    return cleanText(String(value || fallback), MAX_PROMPT, "Task result") || fallback;
  } catch (_error) {
    return fallback;
  }
}

function cloneTasks(tasks) {
  const clone = Object.create(null);
  for (const [uuid, task] of Object.entries(tasks)) clone[uuid] = structuredClone(publicTask(task));
  return clone;
}

function exactTaskKeys(task) {
  return plainObject(task)
    && Object.keys(task).length === TASK_PUBLIC_FIELDS.length
    && TASK_PUBLIC_FIELDS.every((field) => Object.hasOwn(task, field));
}

function validateTaskRecord(task, uuid) {
  if (!exactTaskKeys(task)) throw new Error("Invalid task fields");
  if (cleanId(task.uuid) !== uuid) throw new Error("Task ID mismatch");
  cleanText(task.name, MAX_NAME, "Task name", { required: true });
  if (!VALID_TYPES.has(task.type)) throw new Error("Invalid task type");
  if (!VALID_STATES.has(task.state)) throw new Error("Invalid task state");
  cleanText(task.prompt, MAX_PROMPT, "Task prompt", { required: true });
  const schedule = task.type === "scheduled" ? normalizeSchedule(task.schedule) : null;
  const plan = task.type === "planned" ? normalizePlan(task.plan) : null;
  if ((task.type === "scheduled") !== Boolean(task.schedule) || (task.type === "planned") !== Boolean(task.plan)) {
    throw new Error("Task type data mismatch");
  }
  cleanTimestamp(task.created_at, "Created timestamp");
  cleanTimestamp(task.updated_at, "Updated timestamp");
  for (const field of ["next_run", "last_run", "running_since", "active_scheduled_for", "last_scheduled_for"]) {
    cleanTimestamp(task[field], field, { empty: true });
  }
  cleanText(task.last_result, MAX_PROMPT, "Last result");
  if (task.active_run_id) cleanId(task.active_run_id, "Run ID");
  if (typeof task.active_manual !== "boolean") throw new Error("Invalid active run flag");
  if (task.state === "running" && (!task.running_since || !task.active_run_id)) throw new Error("Incomplete running state");
  if (task.state !== "running" && (task.running_since || task.active_run_id || task.active_scheduled_for || task.active_manual)) {
    throw new Error("Stale running fields");
  }
  return { ...publicTask(task), schedule, plan };
}

function defaultId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export class TaskStore {
  constructor({ storage = null, now = () => Date.now(), id = defaultId, runTask = null } = {}) {
    this.storage = storage;
    this.now = now;
    this.id = id;
    this.runTask = runTask;
    this.tasks = Object.create(null);
    this.restore();
  }

  nowMs() {
    const value = this.now();
    const milliseconds = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(milliseconds)) throw new TaskRuntimeError(500, "Task clock is invalid.");
    return milliseconds;
  }

  restore() {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(TASK_STORAGE_KEY);
      if (!raw) return;
      if (utf8Bytes(raw) > MAX_STORAGE_BYTES) throw new Error("Task storage too large");
      const envelope = JSON.parse(raw);
      if (!plainObject(envelope) || Object.keys(envelope).sort().join(",") !== "tasks,version") throw new Error("Invalid envelope");
      if (envelope.version !== TASK_STORAGE_VERSION || !plainObject(envelope.tasks)) throw new Error("Future envelope");
      const entries = Object.entries(envelope.tasks);
      if (entries.length > MAX_TASKS) throw new Error("Too many tasks");
      const restored = Object.create(null);
      for (const [uuid, task] of entries) restored[uuid] = validateTaskRecord(task, uuid);
      this.tasks = restored;
    } catch (_error) {
      this.tasks = Object.create(null);
      try { this.storage.removeItem(TASK_STORAGE_KEY); } catch (_removeError) {}
    }
  }

  commit(candidate) {
    if (Object.keys(candidate).length > MAX_TASKS) throw new TaskRuntimeError(413, "Browser task limit reached.");
    const encoded = JSON.stringify({ version: TASK_STORAGE_VERSION, tasks: candidate });
    if (utf8Bytes(encoded) > MAX_STORAGE_BYTES) throw new TaskRuntimeError(413, "Browser task storage limit reached.");
    if (this.storage) {
      try { this.storage.setItem(TASK_STORAGE_KEY, encoded); } catch (_error) {
        throw new TaskRuntimeError(507, "Unable to save tasks in browser storage.");
      }
    }
    this.tasks = candidate;
  }

  transact(mutator) {
    const candidate = cloneTasks(this.tasks);
    const result = mutator(candidate);
    this.commit(candidate);
    return result;
  }

  get(uuid) {
    const id = cleanId(uuid);
    return publicTask(this.tasks[id] || null);
  }

  list() {
    return Object.values(this.tasks).map(publicTask).sort((left, right) => {
      if (left.state === "disabled" && right.state !== "disabled") return 1;
      if (right.state === "disabled" && left.state !== "disabled") return -1;
      const leftNext = left.next_run || "9999";
      const rightNext = right.next_run || "9999";
      return leftNext.localeCompare(rightNext)
        || left.created_at.localeCompare(right.created_at)
        || left.uuid.localeCompare(right.uuid);
    });
  }

  create(input) {
    assertSafeTree(input);
    exactKeys(input, new Set(["uuid", "name", "type", "prompt", "message", "command", "schedule", "plan", "state"]));
    if (input.command !== undefined && input.command !== "message") {
      throw new TaskRuntimeError(400, "Only the browser-safe message command is supported.");
    }
    const uuid = cleanId(input.uuid || this.id());
    if (Object.hasOwn(this.tasks, uuid)) throw new TaskRuntimeError(409, "Task already exists.");
    const type = String(input.type || "scheduled").trim().toLowerCase();
    if (type === "adhoc") throw new TaskRuntimeError(400, "Ad-hoc external-token tasks are unavailable in the browser runtime.");
    if (!VALID_TYPES.has(type)) throw new TaskRuntimeError(400, "Task type must be scheduled or planned.");
    const prompt = cleanText(input.prompt ?? input.message ?? "", MAX_PROMPT, "Task prompt", { required: true });
    const state = String(input.state || "idle").trim().toLowerCase();
    if (!new Set(["idle", "disabled"]).has(state)) throw new TaskRuntimeError(400, "New task state must be idle or disabled.");
    const schedule = type === "scheduled" ? normalizeSchedule(input.schedule) : null;
    const plan = type === "planned" ? normalizePlan(input.plan) : null;
    if (type === "scheduled" && input.plan != null) throw new TaskRuntimeError(400, "Scheduled tasks cannot contain a plan.");
    if (type === "planned" && input.schedule != null) throw new TaskRuntimeError(400, "Planned tasks cannot contain a schedule.");
    const nowMs = this.nowMs();
    const timestamp = isoTime(nowMs);
    const nextRun = state === "disabled" ? "" : type === "scheduled"
      ? nextScheduledRun(schedule, nowMs)
      : plan.todo[0] || "";
    const task = {
      uuid,
      name: cleanText(input.name, MAX_NAME, "Task name", { required: true }),
      type,
      state,
      prompt,
      schedule,
      plan,
      created_at: timestamp,
      updated_at: timestamp,
      next_run: nextRun,
      last_run: "",
      last_result: "",
      running_since: "",
      active_run_id: "",
      active_scheduled_for: "",
      active_manual: false,
      last_scheduled_for: "",
    };
    this.transact((candidate) => { candidate[uuid] = task; });
    return publicTask(task);
  }

  update(uuid, patch) {
    assertSafeTree(patch);
    exactKeys(patch, new Set(["name", "prompt", "message", "command", "schedule", "plan", "state"]));
    const id = cleanId(uuid);
    const current = this.tasks[id];
    if (!current) throw new TaskRuntimeError(404, "Task not found.");
    if (current.state === "running") throw new TaskRuntimeError(409, "Running tasks cannot be edited.");
    if (patch.command !== undefined && patch.command !== "message") {
      throw new TaskRuntimeError(400, "Only the browser-safe message command is supported.");
    }
    const nowMs = this.nowMs();
    return this.transact((candidate) => {
      const task = candidate[id];
      if (Object.hasOwn(patch, "name")) task.name = cleanText(patch.name, MAX_NAME, "Task name", { required: true });
      if (Object.hasOwn(patch, "prompt") || Object.hasOwn(patch, "message")) {
        task.prompt = cleanText(patch.prompt ?? patch.message, MAX_PROMPT, "Task prompt", { required: true });
      }
      if (Object.hasOwn(patch, "schedule")) {
        if (task.type !== "scheduled") throw new TaskRuntimeError(400, "Only scheduled tasks have a schedule.");
        task.schedule = normalizeSchedule(patch.schedule);
      }
      if (Object.hasOwn(patch, "plan")) {
        if (task.type !== "planned") throw new TaskRuntimeError(400, "Only planned tasks have a plan.");
        task.plan = normalizePlan(patch.plan);
      }
      if (Object.hasOwn(patch, "state")) {
        const state = String(patch.state).trim().toLowerCase();
        if (!new Set(["idle", "disabled", "error"]).has(state)) throw new TaskRuntimeError(400, "Task state is invalid.");
        task.state = state;
      }
      task.updated_at = isoTime(nowMs);
      task.next_run = task.state === "disabled" ? "" : task.type === "scheduled"
        ? nextScheduledRun(task.schedule, nowMs)
        : task.plan.todo[0] || "";
      return publicTask(task);
    });
  }

  setEnabled(uuid, enabled) {
    return this.update(uuid, { state: enabled ? "idle" : "disabled" });
  }

  delete(uuid) {
    const id = cleanId(uuid);
    if (!Object.hasOwn(this.tasks, id)) throw new TaskRuntimeError(404, "Task not found.");
    if (this.tasks[id].state === "running") throw new TaskRuntimeError(409, "Running tasks cannot be deleted.");
    this.transact((candidate) => { delete candidate[id]; });
    return null;
  }

  claim(uuid, { manual = false, scheduledFor = "" } = {}) {
    const id = cleanId(uuid);
    const nowMs = this.nowMs();
    const runId = cleanId(this.id(), "Run ID");
    return this.transact((candidate) => {
      const task = candidate[id];
      if (!task) throw new TaskRuntimeError(404, "Task not found.");
      if (task.state === "disabled") throw new TaskRuntimeError(409, "Disabled tasks cannot run.");
      if (task.state === "running") throw new TaskRuntimeError(409, "Task is already running.");
      if (scheduledFor && task.last_scheduled_for === scheduledFor) throw new TaskRuntimeError(409, "Task occurrence was already run.");
      if (!manual && (!scheduledFor || task.next_run !== scheduledFor)) {
        throw new TaskRuntimeError(409, "Task occurrence is no longer due.");
      }
      if (!manual && task.type === "planned") {
        task.plan.todo = task.plan.todo.filter((time) => time !== scheduledFor);
        task.plan.in_progress = scheduledFor;
        task.next_run = "";
      }
      task.state = "running";
      task.running_since = isoTime(nowMs);
      task.active_run_id = runId;
      task.active_scheduled_for = scheduledFor;
      task.active_manual = manual;
      task.updated_at = isoTime(nowMs);
      return {
        run_id: runId,
        task_id: id,
        manual,
        scheduled_for: scheduledFor,
        command: "message",
        message: task.prompt,
        task: publicTask(task),
      };
    });
  }

  finish(uuid, runId, { result = "Task completed.", error = "" } = {}) {
    const id = cleanId(uuid);
    const cleanRunId = cleanId(runId, "Run ID");
    const nowMs = this.nowMs();
    return this.transact((candidate) => {
      const task = candidate[id];
      if (!task || task.state !== "running" || task.active_run_id !== cleanRunId) {
        throw new TaskRuntimeError(409, "Task run is no longer active.");
      }
      const scheduledFor = task.active_scheduled_for;
      const manual = task.active_manual;
      task.last_run = isoTime(nowMs);
      task.last_result = safeRunText(error || result, Boolean(error));
      task.state = error ? "error" : "idle";
      if (!manual && scheduledFor) {
        task.last_scheduled_for = scheduledFor;
        if (task.type === "planned") {
          task.plan.in_progress = "";
          task.plan.done = [...new Set([...task.plan.done, scheduledFor])].sort();
        }
      }
      task.running_since = "";
      task.active_run_id = "";
      task.active_scheduled_for = "";
      task.active_manual = false;
      task.updated_at = isoTime(nowMs);
      if (!manual) {
        task.next_run = task.type === "scheduled"
          ? nextScheduledRun(task.schedule, nowMs)
          : task.plan.todo[0] || "";
      }
      return publicTask(task);
    });
  }

  async execute(uuid, options = {}) {
    if (typeof this.runTask !== "function") {
      throw new TaskRuntimeError(503, `Task runner is not integrated. ${TASK_BROWSER_LIMITATION}`);
    }
    const run = this.claim(uuid, options);
    try {
      const output = await this.runTask(publicTask(run.task), { ...run, task: undefined });
      const result = typeof output === "string" ? output : output?.result || "Task completed.";
      return { ok: true, run, task: this.finish(uuid, run.run_id, { result }) };
    } catch (error) {
      const message = safeRunText(error instanceof Error ? error.message : String(error), true);
      return { ok: false, run, task: this.finish(uuid, run.run_id, { error: message }), error: message };
    }
  }

  async run(uuid) {
    return this.execute(uuid, { manual: true });
  }

  repairStale(nowMs = this.nowMs()) {
    const stale = Object.values(this.tasks).filter((task) => (
      task.state === "running"
      && Date.parse(task.running_since) <= nowMs - STALE_RUNNING_MS
    ));
    if (!stale.length) return [];
    return this.transact((candidate) => stale.map((current) => {
      const task = candidate[current.uuid];
      const scheduledFor = task.active_scheduled_for;
      if (!task.active_manual && scheduledFor) {
        task.last_scheduled_for = scheduledFor;
        if (task.type === "planned") {
          task.plan.in_progress = "";
          task.plan.done = [...new Set([...task.plan.done, scheduledFor])].sort();
        }
      }
      task.state = "error";
      task.last_run = isoTime(nowMs);
      task.last_result = `Interrupted because the browser page was unavailable. ${TASK_BROWSER_LIMITATION}`;
      task.running_since = "";
      task.active_run_id = "";
      task.active_scheduled_for = "";
      task.active_manual = false;
      task.updated_at = isoTime(nowMs);
      task.next_run = task.type === "scheduled"
        ? nextScheduledRun(task.schedule, nowMs)
        : task.plan.todo[0] || "";
      return task.uuid;
    }));
  }

  async reconcile() {
    const nowMs = this.nowMs();
    const repaired = this.repairStale(nowMs);
    if (typeof this.runTask !== "function") {
      return { repaired, runs: [], limitation: TASK_BROWSER_LIMITATION };
    }
    const due = this.list().filter((task) => (
      task.state !== "disabled"
      && task.state !== "running"
      && task.next_run
      && Date.parse(task.next_run) <= nowMs
    )).slice(0, MAX_RECONCILE_RUNS);
    const runs = [];
    for (const task of due) {
      const current = this.tasks[task.uuid];
      if (!current || current.state === "running" || current.next_run !== task.next_run) continue;
      runs.push(await this.execute(task.uuid, { manual: false, scheduledFor: task.next_run }));
    }
    return { repaired, runs, limitation: TASK_BROWSER_LIMITATION };
  }
}

function apiError(error) {
  return {
    status: error instanceof TaskRuntimeError ? error.status : 400,
    body: { ok: false, error: error instanceof Error ? error.message : String(error) },
  };
}

export async function dispatchTaskApi(store, path, input) {
  try {
    if (!(store instanceof TaskStore)) throw new TaskRuntimeError(500, "Task runtime is unavailable.");
    const endpoint = String(path || "").replace(/^\/+/, "").replace(/^api\//, "").replace(/\/$/, "");
    if (endpoint !== TASK_ENDPOINT) return { status: 404, body: { ok: false, error: "Endpoint not found." } };
    assertSafeTree(input);
    const action = String(input.action || "").trim().toLowerCase();
    if (action === "list") {
      exactKeys(input, new Set(["action"]));
      return { status: 200, body: { ok: true, tasks: store.list(), limitation: TASK_BROWSER_LIMITATION } };
    }
    if (action === "create") {
      exactKeys(input, new Set(["action", "task"]));
      return { status: 200, body: { ok: true, task: store.create(input.task) } };
    }
    if (action === "update") {
      exactKeys(input, new Set(["action", "task_id", "patch"]));
      return { status: 200, body: { ok: true, task: store.update(input.task_id, input.patch) } };
    }
    if (action === "delete") {
      exactKeys(input, new Set(["action", "task_id"]));
      store.delete(input.task_id);
      return { status: 200, body: { ok: true, task: null } };
    }
    if (action === "run") {
      exactKeys(input, new Set(["action", "task_id"]));
      return { status: 200, body: { ok: true, execution: await store.run(input.task_id) } };
    }
    if (action === "enable" || action === "disable") {
      exactKeys(input, new Set(["action", "task_id"]));
      return { status: 200, body: { ok: true, task: store.setEnabled(input.task_id, action === "enable") } };
    }
    if (action === "reconcile") {
      exactKeys(input, new Set(["action"]));
      return { status: 200, body: { ok: true, ...(await store.reconcile()) } };
    }
    throw new TaskRuntimeError(400, `Unknown action: ${action}`);
  } catch (error) {
    return apiError(error);
  }
}

export function createTasksApi(options = {}) {
  const store = new TaskStore(options);
  return { store, dispatch: (path, input) => dispatchTaskApi(store, path, input) };
}

let singleton = null;

function defaultBrowserStorage() {
  try { return globalThis.localStorage || null; } catch (_error) { return null; }
}

export function getTasksApi() {
  if (!singleton) singleton = createTasksApi({ storage: defaultBrowserStorage(), runTask: null });
  return singleton;
}

export const tasksApi = Object.freeze({
  get store() { return getTasksApi().store; },
  dispatch(path, input) { return getTasksApi().dispatch(path, input); },
  setRunner(runTask) {
    if (runTask !== null && typeof runTask !== "function") {
      throw new TaskRuntimeError(400, "Task runner must be a function or null.");
    }
    getTasksApi().store.runTask = runTask;
  },
});

export { STALE_RUNNING_MS };
