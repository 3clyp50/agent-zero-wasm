const STORAGE_KEY = "agent-zero-wasm:goals";
const STORAGE_VERSION = 1;
const MAX_CONTEXTS = 128;
const MAX_CONTEXT_ID = 128;
const MAX_OBJECTIVE = 4096;
const MAX_NOTE = 4096;
const MAX_TOKEN_BUDGET = 100_000_000;
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_STORAGE_BYTES = 256 * 1024;
const GOAL_ENDPOINT = "plugins/_goal/goal";

const VALID_STATUSES = new Set(["active", "paused", "complete", "blocked"]);
const FINAL_STATUSES = new Set(["complete", "blocked"]);
const SAFE_CONTEXT_ID = /^[A-Za-z0-9_.-]+$/;
const SECRET_FIELDS = new Set([
  "auth",
  "apikey",
  "apitoken",
  "apisecret",
  "authorization",
  "bearer",
  "bearertoken",
  "clientsecret",
  "cookie",
  "credential",
  "credentials",
  "privatekey",
  "password",
  "passwd",
  "secret",
  "session",
  "sessionid",
  "setcookie",
  "token",
  "accesstoken",
  "refreshtoken",
]);
const META_CONTEXT_IDS = new Set(["__proto__", "prototype", "constructor"]);

export const PUBLIC_GOAL_FIELDS = Object.freeze([
  "context_id",
  "objective",
  "status",
  "created_by",
  "token_budget",
  "created_at",
  "active_since",
  "elapsed_seconds",
  "updated_at",
  "note",
]);

export const GOAL_WASM_CAPABILITY = Object.freeze({
  persistence: "browser-local",
  per_chat: true,
  tool_dispatch: "main-realm-authority",
  response_loop_enforcement: true,
  prompt_extension_injection: true,
  integration_status: "integrated-shared-worker-registration",
  unavailable_reason: "",
});

export const GOAL_COMMAND_DESCRIPTOR = Object.freeze({
  name: "goal",
  description: "Create, inspect, pause, resume, edit, or delete this chat goal.",
  argument_hint: "[objective|status|pause|resume|edit <goal>|delete|auto]",
  browser_local: true,
});

export const GOAL_TOOL_SPEC = Object.freeze({
  name: "goal",
  description: "Inspect, create, or finish the current chat goal.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["get", "create", "update"] },
      objective: { type: "string", maxLength: MAX_OBJECTIVE },
      status: { type: "string", enum: ["complete", "blocked"] },
      note: { type: "string", maxLength: MAX_NOTE },
      token_budget: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TOKEN_BUDGET,
      },
    },
    required: ["action"],
  },
});

class GoalRuntimeError extends Error {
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
  if (!plainObject(value)) throw new GoalRuntimeError(400, "Request body must be an object.");
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new GoalRuntimeError(400, message);
  }
}

function assertSafeTree(value) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (_error) {
    throw new GoalRuntimeError(400, "Request body is invalid.");
  }
  if (utf8Bytes(encoded) > MAX_REQUEST_BYTES) {
    throw new GoalRuntimeError(413, "Request body is too large.");
  }

  const seen = new WeakSet();
  let nodes = 0;
  const visit = (item, depth = 0) => {
    if (!item || typeof item !== "object") return;
    if (depth > 8 || ++nodes > 512) {
      throw new GoalRuntimeError(413, "Request body is too large.");
    }
    if (seen.has(item) || (!plainObject(item) && !Array.isArray(item))) {
      throw new GoalRuntimeError(400, "Request body is invalid.");
    }
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (SECRET_FIELDS.has(normalized)) {
        throw new GoalRuntimeError(400, "Credential fields are not supported.");
      }
      visit(child, depth + 1);
    }
    seen.delete(item);
  };
  visit(value);
}

function cleanText(value, maximum, label, { required = false, collapse = false } = {}) {
  if (typeof value !== "string") throw new GoalRuntimeError(400, `${label} must be text.`);
  const cleaned = collapse ? value.replace(/\s+/g, " ").trim() : value.trim();
  if (required && !cleaned) throw new GoalRuntimeError(400, `${label} is required`);
  if (
    cleaned.length > maximum
    || utf8Bytes(cleaned) > maximum * 4
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cleaned)
  ) {
    throw new GoalRuntimeError(413, `${label} is too large or invalid.`);
  }
  return cleaned;
}

function cleanContextId(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new GoalRuntimeError(400, "A chat context is required");
  }
  const contextId = value.trim();
  if (
    contextId.length > MAX_CONTEXT_ID
    || utf8Bytes(contextId) > MAX_CONTEXT_ID * 4
    || !SAFE_CONTEXT_ID.test(contextId)
    || META_CONTEXT_IDS.has(contextId.toLowerCase())
  ) {
    throw new GoalRuntimeError(400, "Chat context is invalid.");
  }
  return contextId;
}

function cleanStatus(value) {
  if (typeof value !== "string") {
    throw new GoalRuntimeError(400, "Goal status must be active, paused, complete, or blocked");
  }
  const status = value.trim().toLowerCase();
  if (!VALID_STATUSES.has(status)) {
    throw new GoalRuntimeError(400, "Goal status must be active, paused, complete, or blocked");
  }
  return status;
}

function cleanCreatedBy(value) {
  const createdBy = String(value || "user").trim().toLowerCase();
  return createdBy === "model" ? "model" : "user";
}

function cleanTokenBudget(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  if (numeric > MAX_TOKEN_BUDGET) {
    throw new GoalRuntimeError(413, "Token budget is too large.");
  }
  return numeric;
}

function cleanElapsed(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : 0;
}

function validTimestamp(value, { empty = false } = {}) {
  if (typeof value !== "string" || value.length > 40) return false;
  if (!value && empty) return true;
  return Boolean(value && Number.isFinite(Date.parse(value)));
}

function exactGoalKeys(value) {
  return plainObject(value)
    && Object.keys(value).length === PUBLIC_GOAL_FIELDS.length
    && PUBLIC_GOAL_FIELDS.every((field) => Object.hasOwn(value, field));
}

export function publicGoal(goal) {
  if (!goal) return null;
  return Object.fromEntries(PUBLIC_GOAL_FIELDS.map((field) => [field, goal[field]]));
}

export const stripGoal = publicGoal;

function validateStoredGoal(value, contextId) {
  if (!exactGoalKeys(value)) throw new Error("Invalid stored goal fields");
  if (value.context_id !== contextId || cleanContextId(value.context_id) !== contextId) {
    throw new Error("Stored goal context mismatch");
  }
  if (typeof value.objective !== "string" || !value.objective || value.objective.length > MAX_OBJECTIVE) {
    throw new Error("Invalid stored goal objective");
  }
  if (!VALID_STATUSES.has(value.status)) throw new Error("Invalid stored goal status");
  if (!new Set(["user", "model"]).has(value.created_by)) throw new Error("Invalid stored goal owner");
  const tokenBudget = cleanTokenBudget(value.token_budget);
  if (tokenBudget !== value.token_budget) throw new Error("Invalid stored token budget");
  if (
    !validTimestamp(value.created_at)
    || !validTimestamp(value.active_since, { empty: true })
    || !validTimestamp(value.updated_at)
  ) {
    throw new Error("Invalid stored goal timestamps");
  }
  if (!Number.isSafeInteger(value.elapsed_seconds) || value.elapsed_seconds < 0) {
    throw new Error("Invalid stored elapsed time");
  }
  if (typeof value.note !== "string" || value.note.length > MAX_NOTE) {
    throw new Error("Invalid stored note");
  }
  return publicGoal(value);
}

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch (_error) {
    return null;
  }
}

function cloneGoals(goals) {
  const clone = Object.create(null);
  for (const [contextId, goal] of Object.entries(goals)) clone[contextId] = publicGoal(goal);
  return clone;
}

function secondsBetween(start, endMs) {
  const startMs = Date.parse(start || "");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class GoalStore {
  constructor({ storage = defaultStorage(), now = () => Date.now() } = {}) {
    this.storage = storage;
    this.now = now;
    this.goals = Object.create(null);
    this.#restore();
  }

  #nowMs() {
    const value = this.now();
    const milliseconds = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(milliseconds)) throw new GoalRuntimeError(500, "Goal clock is invalid.");
    return milliseconds;
  }

  #restore() {
    if (!this.storage) return;
    let raw = null;
    try {
      raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return;
      if (utf8Bytes(raw) > MAX_STORAGE_BYTES) throw new Error("Goal storage is too large");
      const envelope = JSON.parse(raw);
      exactKeys(envelope, new Set(["version", "goals"]), "Invalid goal storage envelope.");
      if (envelope.version !== STORAGE_VERSION || !plainObject(envelope.goals)) {
        throw new Error("Unsupported goal storage envelope");
      }
      const entries = Object.entries(envelope.goals);
      if (entries.length > MAX_CONTEXTS) throw new Error("Too many stored goals");
      this.goals = Object.create(null);
      for (const [contextId, goal] of entries) {
        this.goals[contextId] = validateStoredGoal(goal, contextId);
      }
    } catch (_error) {
      this.goals = Object.create(null);
      try {
        this.storage.removeItem(STORAGE_KEY);
      } catch (_removeError) {}
    }
  }

  #commit(candidate) {
    if (Object.keys(candidate).length > MAX_CONTEXTS) {
      throw new GoalRuntimeError(413, "Browser goal limit reached.");
    }
    const envelope = JSON.stringify({ version: STORAGE_VERSION, goals: candidate });
    if (utf8Bytes(envelope) > MAX_STORAGE_BYTES) {
      throw new GoalRuntimeError(413, "Browser goal storage limit reached.");
    }
    if (this.storage) {
      try {
        this.storage.setItem(STORAGE_KEY, envelope);
      } catch (_error) {
        throw new GoalRuntimeError(507, "Unable to save goal in browser storage.");
      }
    }
    this.goals = candidate;
  }

  get(contextId) {
    const id = cleanContextId(contextId);
    return publicGoal(this.goals[id] || null);
  }

  elapsedSeconds(goal, nowMs = this.#nowMs()) {
    if (!goal) return 0;
    let elapsed = cleanElapsed(goal.elapsed_seconds);
    if (goal.status === "active") elapsed += secondsBetween(goal.active_since, nowMs);
    return elapsed;
  }

  create(contextId, objective, { createdBy = "user", tokenBudget = null } = {}) {
    const id = cleanContextId(contextId);
    const cleanedObjective = cleanText(objective, MAX_OBJECTIVE, "Goal objective", {
      required: true,
      collapse: true,
    });
    const nowMs = this.#nowMs();
    const now = isoTime(nowMs);
    const current = this.goals[id];
    const candidate = cloneGoals(this.goals);
    candidate[id] = {
      context_id: id,
      objective: cleanedObjective,
      status: "active",
      created_by: cleanCreatedBy(createdBy),
      token_budget: cleanTokenBudget(tokenBudget),
      created_at: current?.created_at || now,
      active_since: now,
      elapsed_seconds: 0,
      updated_at: now,
      note: "",
    };
    this.#commit(candidate);
    return publicGoal(candidate[id]);
  }

  update(contextId, changes = {}) {
    const id = cleanContextId(contextId);
    const current = this.goals[id];
    if (!current) throw new GoalRuntimeError(404, "Goal not found");
    exactKeys(changes, new Set(["objective", "status", "note", "token_budget"]));

    const nowMs = this.#nowMs();
    const now = isoTime(nowMs);
    const next = publicGoal(current);
    if (Object.hasOwn(changes, "objective")) {
      next.objective = cleanText(changes.objective, MAX_OBJECTIVE, "Goal objective", {
        required: true,
        collapse: true,
      });
    }
    if (Object.hasOwn(changes, "status")) {
      const status = cleanStatus(changes.status);
      if (next.status === "active" && status !== "active") {
        next.elapsed_seconds = this.elapsedSeconds(next, nowMs);
        next.active_since = "";
      } else if (next.status !== "active" && status === "active") {
        next.active_since = now;
      }
      next.status = status;
    }
    if (Object.hasOwn(changes, "note")) {
      next.note = cleanText(changes.note, MAX_NOTE, "Goal note");
    }
    if (Object.hasOwn(changes, "token_budget")) {
      next.token_budget = cleanTokenBudget(changes.token_budget);
    }
    next.updated_at = now;
    const candidate = cloneGoals(this.goals);
    candidate[id] = next;
    this.#commit(candidate);
    return publicGoal(next);
  }

  delete(contextId) {
    const id = cleanContextId(contextId);
    if (!Object.hasOwn(this.goals, id)) return null;
    const candidate = cloneGoals(this.goals);
    delete candidate[id];
    this.#commit(candidate);
    return null;
  }

  clear(contextId) {
    return this.delete(contextId);
  }

  exportContext(contextId) {
    return { version: STORAGE_VERSION, goal: this.get(contextId) };
  }

  importContext(contextId, payload) {
    const id = cleanContextId(contextId);
    exactKeys(payload, new Set(["version", "goal"]), "Invalid goal transfer envelope.");
    if (payload.version !== STORAGE_VERSION) {
      throw new GoalRuntimeError(400, "Goal transfer version is unsupported.");
    }
    if (payload.goal === null) {
      this.delete(id);
      return null;
    }
    assertSafeTree(payload.goal);
    const imported = validateStoredGoal({ ...payload.goal, context_id: id }, id);
    const candidate = cloneGoals(this.goals);
    candidate[id] = imported;
    this.#commit(candidate);
    return publicGoal(imported);
  }
}

function apiError(error) {
  const status = error instanceof GoalRuntimeError ? error.status : 400;
  return {
    status,
    body: { ok: false, error: error instanceof Error ? error.message : String(error) },
  };
}

function normalizedEndpoint(path) {
  return String(path || "").replace(/^\/+/, "").replace(/^api\//, "").replace(/\/$/, "");
}

export function dispatchGoalApi(store, path, input) {
  try {
    if (!(store instanceof GoalStore)) throw new GoalRuntimeError(500, "Goal runtime is unavailable.");
    if (normalizedEndpoint(path) !== GOAL_ENDPOINT) {
      return { status: 404, body: { ok: false, error: "Endpoint not found." } };
    }
    assertSafeTree(input);
    if (!plainObject(input)) throw new GoalRuntimeError(400, "Request body must be an object.");
    const action = String(input.action || "").trim().toLowerCase();
    const base = new Set(["action", "context_id"]);

    if (action === "get") {
      exactKeys(input, base);
      return { status: 200, body: { ok: true, goal: store.get(input.context_id) } };
    }
    if (action === "set" || action === "create") {
      exactKeys(input, new Set([...base, "objective", "created_by", "token_budget"]));
      const goal = store.create(input.context_id, input.objective, {
        createdBy: input.created_by,
        tokenBudget: input.token_budget,
      });
      return { status: 200, body: { ok: true, goal } };
    }
    if (action === "update") {
      exactKeys(input, new Set([...base, "objective", "status", "note", "token_budget"]));
      const current = store.get(input.context_id);
      if (!current) throw new GoalRuntimeError(404, "Goal not found");
      const changes = Object.fromEntries(
        ["objective", "status", "note", "token_budget"]
          .filter((key) => Object.hasOwn(input, key))
          .map((key) => [key, input[key]]),
      );
      const goal = store.update(input.context_id, changes);
      return {
        status: 200,
        body: {
          ok: true,
          goal,
          reactivated: FINAL_STATUSES.has(current.status) && goal.status === "active",
        },
      };
    }
    if (action === "pause" || action === "resume") {
      exactKeys(input, base);
      const goal = store.update(input.context_id, {
        status: action === "pause" ? "paused" : "active",
      });
      return { status: 200, body: { ok: true, goal } };
    }
    if (action === "delete" || action === "clear") {
      exactKeys(input, base);
      store.delete(input.context_id);
      return { status: 200, body: { ok: true, goal: null } };
    }
    throw new GoalRuntimeError(400, `Unknown action: ${action}`);
  } catch (error) {
    return apiError(error);
  }
}

function formatElapsed(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${remainder}s`;
  return `${remainder}s`;
}

export function summarizeGoal(store, goal) {
  if (!goal) return "No goal is set for this chat.";
  const lines = [
    `Status: ${goal.status || "active"}`,
    `Goal: ${String(goal.objective || "").trim()}`,
    `Active time: ${formatElapsed(store.elapsedSeconds(goal))}`,
  ];
  if (goal.updated_at) lines.push(`Updated: ${goal.updated_at}`);
  if (goal.note) lines.push(`Note: ${goal.note}`);
  return lines.join("\n");
}

export function goalPromptMessages(store, contextId) {
  const goal = store.get(contextId);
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
      "Keep working autonomously while this goal is active. A response is only an intermediate update and does not end the run. Mark the goal complete once achieved, or blocked only when no safe in-scope action can continue without unavailable information or an external-state change.",
    ].join("\n"),
  }];
}

export function activeGoalContinuation(store, contextId) {
  const goal = store.get(contextId);
  if (!goal || goal.status !== "active") return { continue: false, message: "" };
  return {
    continue: true,
    message:
      "Goal still active. Continue working autonomously and make safe, in-scope choices yourself. Call goal update complete when satisfied, or blocked only when no viable in-scope path remains.",
  };
}

function effects(...items) {
  return { text: "", effects: items.filter((item) => item && Object.keys(item).length) };
}

function toast(message, level = "success") {
  return { type: "toast", message, level };
}

function changed(message, goal, sendText = "") {
  return effects(
    toast(message),
    { type: "goal_changed", goal: publicGoal(goal) },
    sendText ? { type: "send_message", text: sendText } : null,
  );
}

function tailAfterAction(raw) {
  const match = String(raw || "").match(/^\S+\s+([\s\S]*)$/);
  return match ? match[1].trim() : "";
}

export function dispatchGoalCommand(store, payload = {}) {
  const invocation = plainObject(payload?.invocation) ? payload.invocation : {};
  const context = plainObject(payload?.context) ? payload.context : {};
  const rawArguments = String(invocation.raw_arguments || "").trim();
  if (utf8Bytes(rawArguments) > MAX_REQUEST_BYTES) {
    return effects(toast("Goal command is too large.", "error"));
  }
  const suppliedTokens = invocation?.arguments?.tokens;
  const tokens = Array.isArray(suppliedTokens)
    ? suppliedTokens.map((token) => String(token)).slice(0, 128)
    : rawArguments.split(/\s+/).filter(Boolean);
  const contextId = String(context.context_id || "").trim();
  if (!contextId) return effects(toast("Open or create a chat context first.", "error"));
  const action = String(tokens[0] || "").trim().toLowerCase();

  try {
    if (["", "status", "show"].includes(action)) {
      return effects({
        type: "show_markdown",
        title: "Goal",
        content: summarizeGoal(store, store.get(contextId)),
      });
    }
    if (["pause", "paused"].includes(action)) {
      return changed("Goal paused.", store.update(contextId, { status: "paused" }));
    }
    if (["resume", "start", "active"].includes(action)) {
      return changed("Goal resumed.", store.update(contextId, { status: "active" }));
    }
    if (["delete", "clear", "remove"].includes(action)) {
      store.delete(contextId);
      return changed("Goal deleted.", null);
    }
    if (["complete", "done"].includes(action)) {
      return changed("Goal marked complete.", store.update(contextId, { status: "complete" }));
    }
    if (action === "blocked") {
      return changed("Goal marked blocked.", store.update(contextId, {
        status: "blocked",
        note: tailAfterAction(rawArguments),
      }));
    }
    if (action === "edit") {
      return changed("Goal updated.", store.update(contextId, {
        objective: tailAfterAction(rawArguments),
        status: "active",
      }));
    }
    if (["auto", "ask", "model"].includes(action)) {
      const hint = tailAfterAction(rawArguments);
      let prompt =
        "Please create and manage a goal for this chat. Use the goal tools to inspect "
        + "any current goal, create a concise goal objective, and update it when the work "
        + "is complete or genuinely blocked.";
      if (hint) prompt += `\n\nUser hint: ${hint}`;
      return { text: prompt, effects: [] };
    }
    return changed(
      "Goal set.",
      store.create(contextId, rawArguments, { createdBy: "user" }),
      rawArguments,
    );
  } catch (error) {
    return effects(toast(error instanceof Error ? error.message : String(error), "error"));
  }
}

function toolResponse(message) {
  return { message, break_loop: false };
}

export function dispatchGoalTool(store, input = {}, contextId = "") {
  try {
    assertSafeTree(input);
    exactKeys(input, new Set(["action", "objective", "status", "note", "token_budget"]));
    const action = String(input.action || "get").trim().toLowerCase();
    if (["get", "show", "status"].includes(action)) {
      return toolResponse(summarizeGoal(store, store.get(contextId)));
    }
    if (["create", "set"].includes(action)) {
      const goal = store.create(contextId, String(input.objective || ""), {
        createdBy: "model",
        tokenBudget: input.token_budget,
      });
      return toolResponse(`Goal created: ${goal.objective}`);
    }
    const requestedStatus = ["complete", "blocked"].includes(action)
      ? action
      : String(input.status || "").trim().toLowerCase();
    if (["update", "complete", "blocked"].includes(action)) {
      if (!FINAL_STATUSES.has(requestedStatus)) {
        return toolResponse(
          "Model-managed goal updates may only mark goals complete or blocked.",
        );
      }
      const changes = { status: requestedStatus };
      if (input.objective) changes.objective = input.objective;
      if (input.note) changes.note = input.note;
      return toolResponse(summarizeGoal(store, store.update(contextId, changes)));
    }
    return toolResponse("Unknown goal action. Supported actions: get, create, update.");
  } catch (error) {
    return toolResponse(error instanceof Error ? error.message : String(error));
  }
}

export function createGoalApi(options = {}) {
  const store = new GoalStore(options);
  return {
    store,
    dispatch(path, input) {
      return dispatchGoalApi(store, path, input);
    },
  };
}

export {
  FINAL_STATUSES,
  GOAL_ENDPOINT,
  GoalRuntimeError,
  MAX_CONTEXTS,
  MAX_NOTE,
  MAX_OBJECTIVE,
  MAX_STORAGE_BYTES,
  MAX_TOKEN_BUDGET,
  STORAGE_KEY as GOAL_STORAGE_KEY,
  STORAGE_VERSION as GOAL_STORAGE_VERSION,
  VALID_STATUSES,
};
