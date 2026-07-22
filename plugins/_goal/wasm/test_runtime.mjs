import assert from "node:assert/strict";
import test from "node:test";

import {
  GOAL_COMMAND_DESCRIPTOR,
  GOAL_STORAGE_KEY,
  GOAL_STORAGE_VERSION,
  GOAL_TOOL_SPEC,
  GOAL_WASM_CAPABILITY,
  GoalStore,
  MAX_CONTEXTS,
  PUBLIC_GOAL_FIELDS,
  activeGoalContinuation,
  createGoalApi,
  dispatchGoalCommand,
  dispatchGoalTool,
  goalPromptMessages,
  publicGoal,
  summarizeGoal,
} from "./runtime.js";

class MemoryStorage {
  constructor(entries = []) {
    this.values = new Map(entries);
    this.failWrites = false;
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    if (this.failWrites) throw new Error("quota");
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

function clock(start = Date.parse("2026-07-22T10:00:00Z")) {
  let now = start;
  return {
    now: () => now,
    advance(seconds) {
      now += seconds * 1000;
    },
  };
}

function invocation(contextId, rawArguments, tokens = rawArguments.split(/\s+/).filter(Boolean)) {
  return {
    invocation: { raw_arguments: rawArguments, arguments: { tokens } },
    context: { context_id: contextId },
  };
}

test("goals are isolated per chat, persist in a versioned envelope, and expose only the public allowlist", () => {
  const storage = new MemoryStorage();
  const time = clock();
  const store = new GoalStore({ storage, now: time.now });
  const alpha = store.create("chat-alpha", "  Ship   the browser goal  ", {
    createdBy: "user",
    tokenBudget: 1200,
  });
  time.advance(2);
  const beta = store.create("chat-beta", "Review independently", { createdBy: "model" });

  assert.equal(alpha.objective, "Ship the browser goal");
  assert.equal(beta.created_by, "model");
  assert.equal(store.get("chat-alpha").objective, "Ship the browser goal");
  assert.equal(store.get("chat-beta").objective, "Review independently");
  assert.deepEqual(Object.keys(alpha), PUBLIC_GOAL_FIELDS);
  assert.deepEqual(Object.keys(publicGoal({ ...alpha, api_key: "never", loading: true })), PUBLIC_GOAL_FIELDS);

  const envelope = JSON.parse(storage.getItem(GOAL_STORAGE_KEY));
  assert.equal(envelope.version, GOAL_STORAGE_VERSION);
  assert.deepEqual(Object.keys(envelope.goals).sort(), ["chat-alpha", "chat-beta"]);
  assert.equal(JSON.stringify(envelope).includes("never"), false);
  assert.equal(JSON.stringify(envelope).includes("loading"), false);

  const restored = new GoalStore({ storage, now: time.now });
  assert.deepEqual(restored.get("chat-alpha"), store.get("chat-alpha"));
  restored.get("chat-alpha").objective = "mutated copy";
  assert.equal(restored.get("chat-alpha").objective, "Ship the browser goal");
});

test("active time accrues only while active across pause, resume, terminal state, and restore", () => {
  const storage = new MemoryStorage();
  const time = clock();
  const store = new GoalStore({ storage, now: time.now });
  const original = store.create("timed-chat", "Measure active time");

  time.advance(5);
  assert.match(summarizeGoal(store, store.get("timed-chat")), /Active time: 5s/);
  const paused = store.update("timed-chat", { status: "paused" });
  assert.equal(paused.elapsed_seconds, 5);
  assert.equal(paused.active_since, "");

  time.advance(100);
  assert.equal(store.elapsedSeconds(store.get("timed-chat")), 5);
  const resumed = store.update("timed-chat", { status: "active" });
  assert.equal(resumed.elapsed_seconds, 5);
  assert.equal(resumed.active_since, "2026-07-22T10:01:45Z");

  time.advance(3);
  const complete = store.update("timed-chat", { status: "complete", note: "Done" });
  assert.equal(complete.elapsed_seconds, 8);
  assert.equal(complete.active_since, "");
  assert.equal(store.elapsedSeconds(complete), 8);

  time.advance(20);
  const recreated = store.create("timed-chat", "New pass");
  assert.equal(recreated.created_at, original.created_at);
  assert.equal(recreated.elapsed_seconds, 0);
  assert.equal(recreated.status, "active");
  assert.equal(recreated.note, "");
});

test("API lifecycle returns stable public errors, reactivation, clear, and bounded validation", () => {
  const storage = new MemoryStorage();
  const time = clock();
  const api = createGoalApi({ storage, now: time.now });
  const call = (input, path = "/plugins/_goal/goal") => api.dispatch(path, input);

  assert.deepEqual(call({ action: "get", context_id: "chat-api" }), {
    status: 200,
    body: { ok: true, goal: null },
  });
  const created = call({
    action: "create",
    context_id: "chat-api",
    objective: "Exercise the API",
    created_by: "user",
    token_budget: 900,
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.goal.token_budget, 900);
  assert.equal(call({ action: "pause", context_id: "chat-api" }).body.goal.status, "paused");
  assert.equal(call({ action: "resume", context_id: "chat-api" }).body.goal.status, "active");
  assert.equal(call({
    action: "update",
    context_id: "chat-api",
    status: "blocked",
    note: "Waiting for user input",
  }).body.goal.status, "blocked");
  const reactivated = call({
    action: "update",
    context_id: "chat-api",
    objective: "Continue safely",
    status: "active",
  });
  assert.equal(reactivated.body.reactivated, true);
  assert.equal(reactivated.body.goal.objective, "Continue safely");
  assert.deepEqual(call({ action: "clear", context_id: "chat-api" }).body, {
    ok: true,
    goal: null,
  });

  assert.deepEqual(call({ action: "update", context_id: "missing", status: "active" }), {
    status: 404,
    body: { ok: false, error: "Goal not found" },
  });
  assert.equal(call({ action: "create", context_id: "", objective: "x" }).status, 400);
  assert.equal(call({ action: "unknown", context_id: "chat" }).body.error, "Unknown action: unknown");
  assert.equal(call({ action: "get", context_id: "chat", api_key: "sk-never" }).body.error, "Credential fields are not supported.");
  assert.equal(call({ action: "get", context_id: "chat", loading: true }).body.error, "Request contains unsupported fields.");
  assert.equal(call({ action: "create", context_id: "chat", objective: "x".repeat(5000) }).status, 413);
  assert.equal(call({ action: "create", context_id: "chat", objective: "x", token_budget: 100_000_001 }).status, 413);
  assert.equal(call({ action: "get", context_id: "chat" }, "/plugins/_other/goal").status, 404);
});

test("collection bounds and failed persistence leave both memory and storage unchanged", () => {
  const storage = new MemoryStorage();
  const store = new GoalStore({ storage });
  for (let index = 0; index < MAX_CONTEXTS; index += 1) {
    store.create(`bounded-${index}`, `Goal ${index}`);
  }
  assert.throws(() => store.create("bounded-overflow", "No room"), /goal limit/i);
  assert.equal(store.get("bounded-0").objective, "Goal 0");

  const before = storage.getItem(GOAL_STORAGE_KEY);
  storage.failWrites = true;
  assert.throws(
    () => store.update("bounded-0", { objective: "Must roll back" }),
    /Unable to save goal/,
  );
  assert.equal(store.get("bounded-0").objective, "Goal 0");
  assert.equal(storage.getItem(GOAL_STORAGE_KEY), before);
});

test("corrupt, future, secret-bearing, and transient-bearing storage fails closed", () => {
  const validGoal = {
    context_id: "chat",
    objective: "Safe",
    status: "active",
    created_by: "user",
    token_budget: null,
    created_at: "2026-07-22T10:00:00Z",
    active_since: "2026-07-22T10:00:00Z",
    elapsed_seconds: 0,
    updated_at: "2026-07-22T10:00:00Z",
    note: "",
  };
  for (const raw of [
    "{bad-json",
    JSON.stringify({ version: 99, goals: {} }),
    JSON.stringify({ version: 1, goals: { chat: { ...validGoal, password: "never" } } }),
    JSON.stringify({ version: 1, goals: { chat: { ...validGoal, saving: true } } }),
  ]) {
    const storage = new MemoryStorage([[GOAL_STORAGE_KEY, raw]]);
    const restored = new GoalStore({ storage });
    assert.equal(restored.get("chat"), null);
    assert.equal(storage.getItem(GOAL_STORAGE_KEY), null);
  }
});

test("slash command parity covers status, lifecycle, blocked note, edit, auto, and objective effects", () => {
  const store = new GoalStore({ storage: new MemoryStorage() });
  assert.equal(
    dispatchGoalCommand(store, invocation("", "status")).effects[0].message,
    "Open or create a chat context first.",
  );

  const created = dispatchGoalCommand(store, invocation("command-chat", "Build goal parity"));
  assert.equal(created.effects[0].message, "Goal set.");
  assert.deepEqual(created.effects[2], { type: "send_message", text: "Build goal parity" });
  assert.equal(store.get("command-chat").objective, "Build goal parity");

  const shown = dispatchGoalCommand(store, invocation("command-chat", "status"));
  assert.equal(shown.effects[0].type, "show_markdown");
  assert.match(shown.effects[0].content, /Goal: Build goal parity/);
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "pause")).effects[0].message, "Goal paused.");
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "resume")).effects[0].message, "Goal resumed.");
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "complete")).effects[0].message, "Goal marked complete.");
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "edit Polish the strip")).effects[0].message, "Goal updated.");
  assert.equal(store.get("command-chat").status, "active");
  assert.equal(store.get("command-chat").objective, "Polish the strip");
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "blocked Browser proof missing")).effects[0].message, "Goal marked blocked.");
  assert.equal(store.get("command-chat").note, "Browser proof missing");

  const automatic = dispatchGoalCommand(store, invocation("command-chat", "auto keep it tight"));
  assert.match(automatic.text, /Please create and manage a goal/);
  assert.match(automatic.text, /User hint: keep it tight/);
  assert.deepEqual(automatic.effects, []);
  assert.equal(dispatchGoalCommand(store, invocation("command-chat", "delete")).effects[0].message, "Goal deleted.");
  assert.equal(store.get("command-chat"), null);
});

test("model tool parity is deterministic, per-chat, and cannot reactivate or receive credentials", () => {
  const store = new GoalStore({ storage: new MemoryStorage() });
  assert.equal(dispatchGoalTool(store, {}, "tool-a").message, "No goal is set for this chat.");
  assert.equal(
    dispatchGoalTool(store, { action: "create", objective: "Finish tool port", token_budget: 500 }, "tool-a").message,
    "Goal created: Finish tool port",
  );
  assert.equal(store.get("tool-a").created_by, "model");
  assert.equal(store.get("tool-b"), null);
  assert.match(
    dispatchGoalTool(store, { action: "update", status: "active" }, "tool-a").message,
    /only mark goals complete or blocked/,
  );
  assert.equal(store.get("tool-a").status, "active");
  assert.match(
    dispatchGoalTool(store, { action: "blocked", note: "No viable path" }, "tool-a").message,
    /Status: blocked/,
  );
  assert.equal(store.get("tool-a").note, "No viable path");
  assert.equal(
    dispatchGoalTool(store, { action: "get", authorization: "Bearer never" }, "tool-a").message,
    "Credential fields are not supported.",
  );
  assert.equal(JSON.stringify(store.get("tool-a")).includes("never"), false);
  assert.equal(GOAL_WASM_CAPABILITY.persistence, "browser-local");
  assert.equal(GOAL_WASM_CAPABILITY.tool_dispatch, "main-realm-authority");
  assert.equal(GOAL_WASM_CAPABILITY.response_loop_enforcement, true);
  assert.equal(GOAL_WASM_CAPABILITY.prompt_extension_injection, true);
  assert.equal(GOAL_WASM_CAPABILITY.integration_status, "integrated-shared-worker-registration");
  assert.equal(GOAL_WASM_CAPABILITY.unavailable_reason, "");
});

test("prompt, continuation, command, and tool seams expose the integrated Worker contract", () => {
  const store = new GoalStore({ storage: new MemoryStorage() });
  assert.equal(GOAL_COMMAND_DESCRIPTOR.name, "goal");
  assert.deepEqual(GOAL_TOOL_SPEC.parameters.properties.status.enum, ["complete", "blocked"]);
  assert.deepEqual(goalPromptMessages(store, "seam-chat"), []);
  assert.deepEqual(activeGoalContinuation(store, "seam-chat"), { continue: false, message: "" });

  store.create("seam-chat", "Integrate the browser goal", { createdBy: "model" });
  const prompts = goalPromptMessages(store, "seam-chat");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].role, "system");
  assert.match(prompts[0].content, /objective: Integrate the browser goal/);
  assert.equal(activeGoalContinuation(store, "seam-chat").continue, true);

  store.update("seam-chat", { status: "paused" });
  assert.deepEqual(goalPromptMessages(store, "seam-chat"), []);
  assert.equal(activeGoalContinuation(store, "seam-chat").continue, false);
});

test("goal transfer preserves public state under the imported chat identity", () => {
  const store = new GoalStore({ storage: new MemoryStorage(), now: () => Date.parse("2026-07-22T10:00:00Z") });
  store.create("source-chat", "Transfer this goal", { tokenBudget: 1200 });
  store.update("source-chat", { status: "paused", note: "Wait for review" });
  const exported = store.exportContext("source-chat");
  const imported = store.importContext("target-chat", exported);
  assert.equal(imported.context_id, "target-chat");
  assert.equal(imported.objective, "Transfer this goal");
  assert.equal(imported.status, "paused");
  assert.equal(imported.note, "Wait for review");
  assert.equal(imported.token_budget, 1200);
  assert.equal(store.get("source-chat").context_id, "source-chat");
  assert.throws(
    () => store.importContext("target-chat", { ...exported, secret: "never" }),
    /Invalid goal transfer envelope/,
  );
});

test("meta-property context IDs and nested credential variants fail closed", () => {
  for (const contextId of ["__proto__", "prototype", "constructor", "CONSTRUCTOR"]) {
    const store = new GoalStore({ storage: new MemoryStorage() });
    assert.throws(() => store.create(contextId, "Unsafe key"), /Chat context is invalid/);
    assert.equal(Object.getPrototypeOf(store.goals), null);
  }

  const api = createGoalApi({ storage: new MemoryStorage() });
  for (const credential of [
    { token: "never" },
    { api_token: "never" },
    { api_secret: "never" },
    { client_secret: "never" },
    { bearer_token: "never" },
    { private_key: "never" },
    { session_id: "never" },
    { cookie: "never" },
  ]) {
    const result = api.dispatch("/plugins/_goal/goal", {
      action: "get",
      context_id: "safe-chat",
      transport: { nested: credential },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "Credential fields are not supported.");
  }

  const unsafeStored = {
    version: GOAL_STORAGE_VERSION,
    goals: {
      chat: {
        context_id: "chat",
        objective: "Unsafe",
        status: "active",
        created_by: "user",
        token_budget: null,
        created_at: "2026-07-22T10:00:00Z",
        active_since: "2026-07-22T10:00:00Z",
        elapsed_seconds: 0,
        updated_at: "2026-07-22T10:00:00Z",
        note: "",
        nested: { client_secret: "never" },
      },
    },
  };
  const storage = new MemoryStorage([[GOAL_STORAGE_KEY, JSON.stringify(unsafeStored)]]);
  const restored = new GoalStore({ storage });
  assert.equal(restored.get("chat"), null);
  assert.equal(storage.getItem(GOAL_STORAGE_KEY), null);
});
