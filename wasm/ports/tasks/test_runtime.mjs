import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_TASKS,
  STALE_RUNNING_MS,
  TASK_BROWSER_CAPABILITIES,
  TASK_BROWSER_LIMITATION,
  TASK_PUBLIC_FIELDS,
  TASK_STORAGE_KEY,
  TASK_STORAGE_VERSION,
  TaskStore,
  createTasksApi,
  nextScheduledRun,
  publicTask,
  tasksApi,
} from "./runtime.js";

class MemoryStorage {
  constructor(entries = []) {
    this.values = new Map(entries);
    this.failWrites = false;
  }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) {
    if (this.failWrites) throw new Error("quota");
    this.values.set(key, String(value));
  }
  removeItem(key) { this.values.delete(key); }
}

function clock(start = "2026-07-22T10:00:00Z") {
  let now = Date.parse(start);
  return {
    now: () => now,
    advance(milliseconds) { now += milliseconds; },
    set(value) { now = Date.parse(value); },
  };
}

function idFactory(prefix = "id") {
  let value = 0;
  return () => `${prefix}-${++value}`;
}

const everyMinute = Object.freeze({
  minute: "*",
  hour: "*",
  day: "*",
  month: "*",
  weekday: "*",
  timezone: "UTC",
});

function scheduled(overrides = {}) {
  return {
    name: "Scheduled browser task",
    type: "scheduled",
    prompt: "Check the browser-local queue and summarize it.",
    schedule: { ...everyMinute },
    ...overrides,
  };
}

function planned(overrides = {}) {
  return {
    name: "Planned browser task",
    type: "planned",
    prompt: "Run the planned browser-local task.",
    plan: { todo: ["2026-07-22T09:59:00Z"], in_progress: "", done: [] },
    ...overrides,
  };
}

test("bounded CRUD persists exact public tasks and orders deterministically", () => {
  const storage = new MemoryStorage();
  const time = clock();
  const store = new TaskStore({ storage, now: time.now, id: idFactory("task") });
  const later = store.create(scheduled({ name: "Zulu" }));
  time.advance(1000);
  const sooner = store.create(planned({ name: "Alpha" }));

  assert.deepEqual(Object.keys(later), TASK_PUBLIC_FIELDS);
  assert.deepEqual(store.list().map((task) => task.uuid), [sooner.uuid, later.uuid]);
  assert.equal(store.get(later.uuid).name, "Zulu");
  const updated = store.update(later.uuid, { name: "Edited", message: "A safe edited message." });
  assert.equal(updated.name, "Edited");
  assert.equal(updated.prompt, "A safe edited message.");
  assert.equal(store.setEnabled(later.uuid, false).state, "disabled");
  assert.equal(store.setEnabled(later.uuid, true).state, "idle");

  const envelope = JSON.parse(storage.getItem(TASK_STORAGE_KEY));
  assert.equal(envelope.version, TASK_STORAGE_VERSION);
  assert.deepEqual(Object.keys(envelope).sort(), ["tasks", "version"]);
  assert.deepEqual(Object.keys(publicTask({ ...updated, password: "never", saving: true })), TASK_PUBLIC_FIELDS);

  store.delete(sooner.uuid);
  assert.equal(store.get(sooner.uuid), null);
  assert.deepEqual(store.list().map((task) => task.uuid), [later.uuid]);
});

test("public task returns deep-clone nested schedule and plan data", () => {
  const store = new TaskStore({ storage: new MemoryStorage(), id: idFactory("clone") });
  const scheduledTask = store.create(scheduled());
  const plannedTask = store.create(planned());
  const fetchedSchedule = store.get(scheduledTask.uuid);
  const fetchedPlan = store.list().find((task) => task.uuid === plannedTask.uuid);
  fetchedSchedule.schedule.minute = "59";
  fetchedPlan.plan.todo.splice(0);
  fetchedPlan.plan.done.push("2026-07-22T12:00:00.000Z");
  assert.equal(store.get(scheduledTask.uuid).schedule.minute, "*");
  assert.deepEqual(store.get(plannedTask.uuid).plan.todo, ["2026-07-22T09:59:00.000Z"]);
  assert.deepEqual(store.get(plannedTask.uuid).plan.done, []);
});

test("manual run invokes the injected message callback exactly once and disabled tasks stay inert", async () => {
  const time = clock();
  const calls = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const store = new TaskStore({
    storage: new MemoryStorage(),
    now: time.now,
    id: idFactory("run"),
    runTask: async (task, run) => {
      calls.push({ task, run });
      await pending;
      return "Manual run complete.";
    },
  });
  const task = store.create(scheduled());
  const first = store.run(task.uuid);
  await assert.rejects(() => store.run(task.uuid), /already running/);
  assert.equal(store.get(task.uuid).state, "running");
  release();
  const completed = await first;
  assert.equal(completed.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].run.command, "message");
  assert.equal(calls[0].run.manual, true);
  assert.equal(store.get(task.uuid).state, "idle");
  assert.equal(store.get(task.uuid).last_result, "Manual run complete.");

  store.setEnabled(task.uuid, false);
  await assert.rejects(() => store.run(task.uuid), /Disabled tasks cannot run/);
  assert.equal(calls.length, 1);
});

test("scheduled reconciliation runs one due occurrence, skips duplicates, and coalesces a clock jump", async () => {
  const time = clock();
  const occurrences = [];
  const store = new TaskStore({
    storage: new MemoryStorage(),
    now: time.now,
    id: idFactory("scheduled"),
    runTask: async (_task, run) => {
      occurrences.push(run.scheduled_for);
      return `Ran ${run.scheduled_for}`;
    },
  });
  const task = store.create(scheduled());
  assert.equal(task.next_run, "2026-07-22T10:01:00.000Z");

  time.set("2026-07-22T10:01:05Z");
  const first = await store.reconcile();
  assert.equal(first.runs.length, 1);
  assert.deepEqual(occurrences, ["2026-07-22T10:01:00.000Z"]);
  assert.equal(store.get(task.uuid).last_scheduled_for, "2026-07-22T10:01:00.000Z");
  assert.equal((await store.reconcile()).runs.length, 0);

  time.set("2026-07-22T15:42:29Z");
  const jumped = await store.reconcile();
  assert.equal(jumped.runs.length, 1, "a visibility clock jump coalesces missed intervals");
  assert.equal(occurrences.length, 2);
  assert.equal(store.get(task.uuid).next_run, "2026-07-22T15:43:00.000Z");
  assert.equal((await store.reconcile()).runs.length, 0);
});

test("planned reconciliation consumes due timestamps once and preserves future work", async () => {
  const time = clock();
  const calls = [];
  const store = new TaskStore({
    storage: new MemoryStorage(),
    now: time.now,
    id: idFactory("planned"),
    runTask: async (_task, run) => { calls.push(run.scheduled_for); return "Planned run complete."; },
  });
  const task = store.create(planned({
    plan: {
      todo: ["2026-07-22T10:05:00Z", "2026-07-22T09:59:00Z"],
      in_progress: "",
      done: [],
    },
  }));
  assert.equal(task.next_run, "2026-07-22T09:59:00.000Z");
  assert.equal((await store.reconcile()).runs.length, 1);
  assert.deepEqual(calls, ["2026-07-22T09:59:00.000Z"]);
  const after = store.get(task.uuid);
  assert.deepEqual(after.plan.done, ["2026-07-22T09:59:00.000Z"]);
  assert.deepEqual(after.plan.todo, ["2026-07-22T10:05:00.000Z"]);
  assert.equal(after.next_run, "2026-07-22T10:05:00.000Z");
  assert.equal((await store.reconcile()).runs.length, 0);
});

test("reload preserves next occurrence, delete removes pending work, and stale runs repair to error", async () => {
  const storage = new MemoryStorage();
  const time = clock();
  const ids = idFactory("reload");
  const first = new TaskStore({ storage, now: time.now, id: ids, runTask: async () => "done" });
  const scheduledTask = first.create(scheduled());
  const pendingTask = first.create(planned({
    plan: { todo: ["2026-07-22T12:00:00Z"], in_progress: "", done: [] },
  }));
  const restored = new TaskStore({ storage, now: time.now, id: ids, runTask: async () => "done" });
  assert.equal(restored.get(scheduledTask.uuid).next_run, scheduledTask.next_run);
  restored.delete(pendingTask.uuid);
  assert.equal(restored.get(pendingTask.uuid), null);

  const run = restored.claim(scheduledTask.uuid, { manual: true });
  time.advance(STALE_RUNNING_MS + 1);
  const afterCrash = new TaskStore({ storage, now: time.now, id: ids, runTask: async () => "never" });
  assert.equal(afterCrash.get(scheduledTask.uuid).active_run_id, run.run_id);
  const reconciled = await afterCrash.reconcile();
  assert.deepEqual(reconciled.repaired, [scheduledTask.uuid]);
  assert.equal(reconciled.runs.length, 0);
  assert.equal(afterCrash.get(scheduledTask.uuid).state, "error");
  assert.match(afterCrash.get(scheduledTask.uuid).last_result, /browser page was unavailable/);
  assert.match(afterCrash.get(scheduledTask.uuid).last_result, /no daemon or background guarantee/);
});

test("schedule, timezone, plan, type, message command, and task runner boundaries are explicit", async () => {
  const store = new TaskStore({ storage: new MemoryStorage(), id: idFactory("validation") });
  assert.throws(() => store.create({ ...scheduled(), schedule: { ...everyMinute, minute: "61" } }), /minute is invalid/);
  assert.throws(() => store.create({ ...scheduled(), schedule: { ...everyMinute, timezone: "Mars\/Olympus" } }), /timezone is invalid/);
  assert.throws(() => store.create({ ...scheduled(), command: "shell" }), /browser-safe message command/);
  assert.throws(() => store.create({ ...scheduled(), type: "adhoc" }), /external-token tasks are unavailable/);
  assert.throws(() => store.create({ ...planned(), plan: { todo: ["not-a-time"], in_progress: "", done: [] } }), /Plan todo is invalid/);
  assert.equal(nextScheduledRun({ ...everyMinute, minute: "*/15" }, Date.parse("2026-07-22T10:01:00Z")), "2026-07-22T10:15:00.000Z");

  const task = store.create(scheduled());
  await assert.rejects(() => store.run(task.uuid), /Task runner is not integrated/);
  assert.equal(store.get(task.uuid).state, "idle");
  assert.equal(TASK_BROWSER_CAPABILITIES.adhoc_external_token, false);
  assert.equal(TASK_BROWSER_CAPABILITIES.background_daemon, false);
  assert.match(TASK_BROWSER_LIMITATION, /only while this browser page is open/);
});

test("sparse annual cron stays bounded instead of scanning every minute", () => {
  let probes = 0;
  const next = nextScheduledRun({
    minute: "0",
    hour: "0",
    day: "1",
    month: "1",
    weekday: "*",
    timezone: "UTC",
  }, Date.parse("2026-01-02T00:00:00Z"), { onProbe: () => { probes += 1; } });
  assert.equal(next, "2027-01-01T00:00:00.000Z");
  assert.ok(probes < 500, `expected fewer than 500 Intl probes, received ${probes}`);
});

test("unsafe or oversized runner output always settles with bounded generic public text", async () => {
  for (const runner of [
    async () => ["api_key = sk", "super-secret-runner-value"].join("-"),
    async () => "x".repeat(20_000),
    async () => { throw new Error("Bearer secret-runner-token-1234567890"); },
    async () => { throw new Error("x".repeat(20_000)); },
  ]) {
    const store = new TaskStore({
      storage: new MemoryStorage(),
      id: idFactory("runner"),
      runTask: runner,
    });
    const task = store.create(scheduled());
    await store.run(task.uuid);
    const settled = store.get(task.uuid);
    assert.notEqual(settled.state, "running");
    assert.ok(settled.last_result.length < 100);
    assert.equal(/sk-super-secret|secret-runner-token|Bearer|api_key|x{100}/.test(settled.last_result), false);
  }
});

test("lazy tasksApi singleton has one shared store and no implicit runner", async () => {
  assert.equal(tasksApi.store, tasksApi.store);
  assert.equal(tasksApi.store.runTask, null);
  tasksApi.setRunner(null);
  await assert.rejects(
    async () => {
      const task = tasksApi.store.create(scheduled({ uuid: "singleton-task" }));
      try { await tasksApi.store.run(task.uuid); } finally { tasksApi.store.delete(task.uuid); }
    },
    /Task runner is not integrated/,
  );
});

test("unsafe IDs, prototype names, nested credentials, and credential material never persist", () => {
  for (const uuid of ["__proto__", "prototype", "constructor", "CONSTRUCTOR", "../escape"]) {
    const store = new TaskStore({ storage: new MemoryStorage() });
    assert.throws(() => store.create(scheduled({ uuid })), /ID is invalid/);
    assert.equal(Object.getPrototypeOf(store.tasks), null);
  }

  for (const unsafe of [
    { api_key: "never" },
    { transport: { client_secret: "never" } },
    { metadata: { private_key: "never" } },
    { session: "never" },
  ]) {
    const storage = new MemoryStorage();
    const store = new TaskStore({ storage, id: idFactory("secret") });
    assert.throws(() => store.create({ ...scheduled(), ...unsafe }), /Credential fields are not supported/);
    assert.equal(storage.getItem(TASK_STORAGE_KEY), null);
  }

  const storage = new MemoryStorage();
  const store = new TaskStore({ storage, id: idFactory("material") });
  assert.throws(() => store.create(scheduled({ prompt: "Use api_key = sk-super-secret-value" })), /Credential material/);
  assert.equal(storage.getItem(TASK_STORAGE_KEY), null);
});

test("corrupt, future, oversized, unsafe, and secret-bearing persisted envelopes fail closed", () => {
  const seedStorage = new MemoryStorage();
  const seed = new TaskStore({ seed: true, storage: seedStorage, id: idFactory("stored") });
  const task = seed.create(scheduled());
  const valid = JSON.parse(seedStorage.getItem(TASK_STORAGE_KEY));
  const cases = [
    "{bad-json",
    JSON.stringify({ version: 99, tasks: {} }),
    JSON.stringify({ ...valid, tasks: { [task.uuid]: { ...valid.tasks[task.uuid], password: "never" } } }),
    JSON.stringify({ ...valid, tasks: { [task.uuid]: { ...valid.tasks[task.uuid], saving: true } } }),
  ];
  for (const raw of cases) {
    const storage = new MemoryStorage([[TASK_STORAGE_KEY, raw]]);
    const restored = new TaskStore({ storage });
    assert.deepEqual(restored.list(), []);
    assert.equal(storage.getItem(TASK_STORAGE_KEY), null);
  }
});

test("task collection is capped and storage failure rolls mutations back atomically", () => {
  const storage = new MemoryStorage();
  const store = new TaskStore({ storage, id: idFactory("bounded") });
  for (let index = 0; index < MAX_TASKS; index += 1) {
    store.create(scheduled({ name: `Task ${index}` }));
  }
  assert.throws(() => store.create(scheduled({ name: "Overflow" })), /task limit/i);
  const first = store.list()[0];
  const before = storage.getItem(TASK_STORAGE_KEY);
  storage.failWrites = true;
  assert.throws(() => store.update(first.uuid, { name: "Must roll back" }), /Unable to save tasks/);
  assert.equal(store.get(first.uuid).name, first.name);
  assert.equal(storage.getItem(TASK_STORAGE_KEY), before);
});

test("API dispatch provides bounded CRUD, enable, run, reconciliation, and public errors", async () => {
  const time = clock();
  const api = createTasksApi({
    storage: new MemoryStorage(),
    now: time.now,
    id: idFactory("api"),
    runTask: async () => "API run complete.",
  });
  const call = (input, path = "/wasm/tasks") => api.dispatch(path, input);
  const created = await call({ action: "create", task: scheduled() });
  assert.equal(created.status, 200);
  const uuid = created.body.task.uuid;
  assert.equal((await call({ action: "list" })).body.tasks.length, 1);
  assert.equal((await call({ action: "disable", task_id: uuid })).body.task.state, "disabled");
  assert.equal((await call({ action: "run", task_id: uuid })).status, 409);
  assert.equal((await call({ action: "enable", task_id: uuid })).body.task.state, "idle");
  assert.equal((await call({ action: "run", task_id: uuid })).body.execution.ok, true);
  assert.equal((await call({ action: "update", task_id: uuid, patch: { name: "API edited" } })).body.task.name, "API edited");
  assert.equal((await call({ action: "reconcile" })).body.ok, true);
  assert.equal((await call({ action: "delete", task_id: uuid })).body.task, null);
  assert.equal((await call({ action: "list", authorization: "Bearer never" })).body.error, "Credential fields are not supported.");
  assert.equal((await call({ action: "list" }, "/other")).status, 404);
});

test("API dispatch preserves a failed runner outcome inside its successful envelope", async () => {
  const api = createTasksApi({
    storage: new MemoryStorage(),
    id: idFactory("failed-api-run"),
    runTask: async () => { throw new Error("Deliberate browser runner failure."); },
  });
  const created = await api.dispatch("/wasm/tasks", { action: "create", task: scheduled() });
  const result = await api.dispatch("/wasm/tasks", { action: "run", task_id: created.body.task.uuid });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.execution.ok, false);
  assert.equal(result.body.execution.error, "Deliberate browser runner failure.");
  assert.equal(result.body.execution.task.state, "error");
});
