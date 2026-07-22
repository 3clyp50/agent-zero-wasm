import assert from "node:assert/strict";
import test from "node:test";

import {
  PROJECTS_CAPABILITIES,
  PROJECTS_STORAGE_KEY,
  createProjectsApi,
} from "./runtime.js";

class MemoryStorage {
  constructor(seed = {}) {
    this.values = new Map(Object.entries(seed));
    this.failWrites = false;
  }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) {
    if (this.failWrites) throw new Error("quota failed");
    this.values.set(key, String(value));
  }
  removeItem(key) { this.values.delete(key); }
}

function project(name, overrides = {}) {
  return {
    name,
    title: name.replaceAll("-", " "),
    description: "Browser-local project",
    instructions: "Keep the work bounded.",
    color: "#00f5d4",
    include_agents_md: false,
    selected_preset: "Default",
    ...overrides,
  };
}

function api(storage = new MemoryStorage()) {
  let id = 0;
  return createProjectsApi({
    storage,
    idFactory: () => `project-${(++id).toString(16).padStart(32, "0")}`,
  });
}

test("CRUD is deterministic and an atomic rename preserves per-chat activation", async () => {
  const storage = new MemoryStorage({ unrelated: "keep" });
  const projects = api(storage);
  assert.equal((await projects.call("projects", { action: "create", project: project("zeta") })).ok, true);
  assert.equal((await projects.call("projects", { action: "create", project: project("alpha") })).ok, true);
  assert.deepEqual((await projects.call("projects", { action: "list" })).data.map((item) => item.name), ["alpha", "zeta"]);

  assert.equal((await projects.call("projects", { action: "activate", context_id: "chat-a", name: "alpha" })).ok, true);
  const updated = await projects.call("projects", {
    action: "update",
    name: "alpha",
    project: project("alpha-renamed", { title: "Alpha renamed", selected_preset: "Research" }),
  });
  assert.equal(updated.ok, true);
  assert.equal((await projects.active("chat-a")).data.name, "alpha-renamed");
  assert.equal((await projects.call("projects", { action: "load", name: "alpha-renamed" })).data.selected_preset, "Research");
  assert.equal(storage.getItem("unrelated"), "keep");

  assert.equal((await projects.call("projects", { action: "delete", name: "alpha-renamed" })).ok, true);
  assert.equal((await projects.active("chat-a")).data, null);
  assert.equal((await projects.call("projects", { action: "load", name: "alpha-renamed" })).ok, false);
});

test("activation is isolated per chat, bounded, deactivatable, and reload-persistent", async () => {
  const storage = new MemoryStorage();
  const first = api(storage);
  await first.call("projects", { action: "create", project: project("alpha") });
  await first.call("projects", { action: "create", project: project("beta") });
  await first.call("projects", { action: "activate", context_id: "chat-a", name: "alpha" });
  await first.call("projects", { action: "activate", context_id: "chat-b", name: "beta" });
  assert.equal((await first.active("chat-a")).data.name, "alpha");
  assert.equal((await first.active("chat-b")).data.name, "beta");

  const second = api(storage);
  assert.equal((await second.active("chat-a")).data.name, "alpha");
  assert.equal((await second.active("chat-b")).data.name, "beta");
  assert.equal((await second.call("projects", { action: "deactivate", context_id: "chat-a" })).ok, true);
  assert.equal((await second.active("chat-a")).data, null);
  assert.equal((await second.active("chat-b")).data.name, "beta");
});

test("preset repair atomically follows renames and falls missing references back to Default", async () => {
  const storage = new MemoryStorage();
  const projects = api(storage);
  await projects.call("projects", { action: "create", project: project("alpha", { selected_preset: "Research" }) });
  await projects.call("projects", { action: "create", project: project("beta", { selected_preset: "Removed" }) });
  await projects.call("projects", { action: "create", project: project("gamma", { selected_preset: "Default" }) });
  const repaired = await projects.repairPresets({
    renames: [{ from: "Research", to: "Deep Research" }],
    allowedNames: ["Default", "Deep Research"],
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.data.changed, 2);
  assert.deepEqual(
    repaired.data.projects.map(({ name, selected_preset }) => [name, selected_preset]),
    [["alpha", "Deep Research"], ["beta", "Default"], ["gamma", "Default"]],
  );
  assert.deepEqual(
    JSON.parse(storage.getItem(PROJECTS_STORAGE_KEY)).projects.map(({ name, selected_preset }) => [name, selected_preset]),
    [["alpha", "Deep Research"], ["beta", "Default"], ["gamma", "Default"]],
  );
});

test("corrupt, future, oversized, and stale-reference storage fail closed and clear", async () => {
  for (const raw of [
    "{broken",
    JSON.stringify({ version: 2, projects: [], activeByChat: {} }),
    "x".repeat(2 * 1024 * 1024 + 1),
    JSON.stringify({
      version: 1,
      projects: [{ id: "project-00000000000000000000000000000001", ...project("alpha") }],
      activeByChat: { "chat-a": "project-ffffffffffffffffffffffffffffffff" },
    }),
  ]) {
    const storage = new MemoryStorage({ [PROJECTS_STORAGE_KEY]: raw, unrelated: "keep" });
    const projects = api(storage);
    assert.deepEqual((await projects.call("projects", { action: "list" })).data, []);
    assert.equal(storage.getItem(PROJECTS_STORAGE_KEY), null);
    assert.equal(storage.getItem("unrelated"), "keep");
  }
});

test("bounds, canonical slugs, duplicate names, unknown fields, credentials, and prototypes are rejected", async () => {
  const projects = api();
  for (const invalid of ["../escape", "alpha/beta", "alpha\\beta", "-alpha", "alpha--beta", "a".repeat(65), "control\u0000"] ) {
    assert.equal((await projects.call("projects", { action: "create", project: project(invalid) })).ok, false);
  }
  assert.equal((await projects.call("projects", { action: "create", project: project("Alpha Lab") })).data.name, "alpha-lab");
  assert.equal((await projects.call("projects", { action: "create", project: project("alpha_lab") })).ok, false);
  assert.equal((await projects.call("projects", { action: "create", project: project("too-long", { instructions: "x".repeat(24_001) }) })).ok, false);
  assert.equal((await projects.call("projects", { action: "create", project: { ...project("unknown"), extra: true } })).ok, false);
  assert.equal((await projects.call("projects", { action: "create", project: { ...project("secret"), api_token: "marker" } })).ok, false);
  assert.match(
    (await projects.call("projects", { action: "create", project: project("agents-file", { include_agents_md: true }) })).error,
    /durable host project path/,
  );

  const polluted = JSON.parse('{"name":"polluted","title":"polluted","description":"","instructions":"","color":"","include_agents_md":false,"selected_preset":"Default","__proto__":{"x":1}}');
  assert.equal((await projects.call("projects", { action: "create", project: polluted })).ok, false);
  const nonPlain = Object.create({ inherited: true });
  Object.assign(nonPlain, project("prototype"));
  assert.equal((await projects.call("projects", { action: "create", project: nonPlain })).ok, false);

  let nested = "Default";
  for (let index = 0; index < 10; index += 1) nested = { value: nested };
  assert.match(
    (await projects.call("projects", { action: "create", project: project("deep", { selected_preset: nested }) })).error,
    /deeply nested/,
  );
});

test("project and active-chat collection limits are enforced", async () => {
  const projectLimited = api();
  for (let index = 0; index < 64; index += 1) {
    assert.equal((await projectLimited.call("projects", {
      action: "create",
      project: project(`project-${index}`),
    })).ok, true);
  }
  assert.match(
    (await projectLimited.call("projects", { action: "create", project: project("project-overflow") })).error,
    /limit reached/,
  );

  const chatLimited = api();
  await chatLimited.call("projects", { action: "create", project: project("active-project") });
  for (let index = 0; index < 128; index += 1) {
    assert.equal((await chatLimited.call("projects", {
      action: "activate",
      context_id: `chat-${index}`,
      name: "active-project",
    })).ok, true);
  }
  assert.match(
    (await chatLimited.call("projects", { action: "activate", context_id: "chat-overflow", name: "active-project" })).error,
    /chat limit reached/,
  );
});

test("failed storage writes leave the prior in-memory and persisted state untouched", async () => {
  const storage = new MemoryStorage();
  const projects = api(storage);
  await projects.call("projects", { action: "create", project: project("stable") });
  const before = storage.getItem(PROJECTS_STORAGE_KEY);
  storage.failWrites = true;
  const failed = await projects.call("projects", { action: "create", project: project("rolled-back") });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /quota failed/);
  assert.equal(storage.getItem(PROJECTS_STORAGE_KEY), before);
  assert.deepEqual((await projects.call("projects", { action: "list" })).data.map((item) => item.name), ["stable"]);
});

test("browser capability flags make unsupported host flows explicit", () => {
  assert.equal(PROJECTS_CAPABILITIES.browserLocalMetadata, true);
  assert.equal(PROJECTS_CAPABILITIES.perChatActivation, true);
  for (const field of ["cloneRepository", "networkToken", "hostFilesystem", "mcpServers", "subprocess", "secrets"]) {
    assert.equal(PROJECTS_CAPABILITIES[field], false);
  }
});
