import assert from "node:assert/strict";
import test from "node:test";

import {
  COMMAND_STORAGE_KEY,
  createCommandsApi,
  parseArguments,
  parseInvocation,
  renderTextTemplate,
} from "./api.js";

class MemoryStorage {
  constructor(entries = []) {
    this.values = new Map(entries);
  }

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

async function call(api, payload, path = "plugins/_commands/commands") {
  return api.dispatch(path, payload);
}

async function save(api, overrides = {}) {
  return call(api, {
    action: "save",
    project_name: "",
    existing_path: "",
    name: "review",
    description: "Review browser-local input.",
    argument_hint: '"quoted text" --mode=fast',
    command_type: "text",
    body: "Review {args.positional.0}; mode={args.flags.mode}; raw={raw}",
    ...overrides,
  });
}

test("fixed declarative built-ins are the only bundled commands", async () => {
  const api = createCommandsApi({ storage: new MemoryStorage() });
  const result = await call(api, { action: "list_effective", context_id: "chat-1" });
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.body.commands.map((command) => command.name).sort(),
    ["attach", "clear", "copy", "models", "new", "nudge", "pause", "plugins", "presets", "resume", "status"],
  );
  assert.ok(result.body.commands.every((command) => command.path.startsWith("builtin://commands/")));
  assert.equal(result.body.scope.browser_local, true);
  assert.equal(result.body.scope.project_scope_available, false);

  const project = await call(api, {
    action: "list_scope",
    project_name: "host-project",
  });
  assert.equal(project.status, 400);
  assert.match(project.body.error, /Project command scope is unavailable/);
});

test("one commands store can expose and resolve a fixed plugin command", async () => {
  const calls = [];
  const api = createCommandsApi({
    storage: new MemoryStorage(),
    extraBuiltins: [{ name: "goal", description: "Manage this chat goal.", argument_hint: "[objective]" }],
    resolveBuiltin: (name, payload) => {
      calls.push([name, payload]);
      return { text: "", effects: [{ type: "goal_changed", goal: null }] };
    },
  });
  const listed = await call(api, { action: "list_effective", context_id: "chat-1" });
  assert.equal(listed.body.commands.some((command) => command.name === "goal"), true);
  const resolved = await call(api, {
    action: "resolve",
    path: "builtin://commands/goal",
    slash_text: "/goal Ship parity",
    project_name: "",
    context_id: "chat-1",
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.resolution.result.effects[0].type, "goal_changed");
  assert.equal(calls[0][0], "goal");
  assert.equal(calls[0][1].context.context_id, "chat-1");
});

test("custom Global commands have precedence and support bounded CRUD", async () => {
  const storage = new MemoryStorage();
  const api = createCommandsApi({ storage });
  const created = await save(api, { name: "status", body: "Custom status: {raw}" });
  assert.equal(created.status, 200);
  assert.equal(created.body.command.path, "browser://commands/global/status");

  const effective = await call(api, { action: "list_effective", context_id: "" });
  const status = effective.body.commands.find((command) => command.name === "status");
  assert.equal(status.path, "browser://commands/global/status");
  assert.equal(status.source_scope_label, "Global");

  const fetched = await call(api, {
    action: "get",
    path: status.path,
    project_name: "",
  });
  assert.equal(fetched.body.command.body, "Custom status: {raw}");

  const duplicate = await call(api, {
    action: "duplicate",
    path: status.path,
    project_name: "",
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.command.name, "status-copy");

  const builtinOverride = await call(api, {
    action: "duplicate",
    path: "builtin://commands/new",
    project_name: "",
  });
  assert.equal(builtinOverride.status, 200);
  assert.equal(builtinOverride.body.command.name, "new");
  assert.equal(builtinOverride.body.command.command_type, "text");

  const renamed = await save(api, {
    existing_path: "browser://commands/global/status-copy",
    name: "status-copy-edited",
    body: "Edited",
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.command.path, "browser://commands/global/status-copy-edited");

  const deleted = await call(api, {
    action: "delete",
    path: "browser://commands/global/status-copy-edited",
    project_name: "",
  });
  assert.equal(deleted.status, 200);
  const missing = await call(api, {
    action: "get",
    path: "browser://commands/global/status-copy-edited",
    project_name: "",
  });
  assert.equal(missing.status, 404);

  const stored = JSON.parse(storage.getItem(COMMAND_STORAGE_KEY));
  assert.equal(stored.version, 1);
  assert.ok(stored.commands.every((command) => (
    Object.keys(command).sort().join(",") === "argument_hint,body,description,name"
  )));
  assert.equal(/api.?key|authorization|credential|password|secret|token/i.test(
    Object.keys(stored).join(" ") + stored.commands.flatMap(Object.keys).join(" "),
  ), false);
});

test("prefix and postfix invocations parse quotes, flags, placeholders, and escaped braces", async () => {
  const api = createCommandsApi({ storage: new MemoryStorage() });
  const created = await save(api, {
    name: "draft",
    body: "First={args.positional.0}; flag={args.flags.mode}; verbose={args.flags.v}; raw={raw}; literal={{raw}}",
  });
  assert.equal(created.status, 200);

  const prefix = await call(api, {
    action: "resolve",
    path: created.body.command.path,
    slash_text: '/draft "hello world" --mode=fast -v',
    project_name: "",
    context_id: "chat",
  });
  assert.equal(prefix.status, 200);
  assert.equal(
    prefix.body.resolution.result.text,
    'First=hello world; flag=fast; verbose=true; raw="hello world" --mode=fast -v; literal={raw}',
  );
  assert.deepEqual(prefix.body.resolution.invocation.arguments.positional, ["hello world"]);

  const postfix = await call(api, {
    action: "resolve",
    path: created.body.command.path,
    slash_text: '"post value" --mode slow /draft',
    project_name: "",
    context_id: "",
  });
  assert.equal(postfix.status, 200);
  assert.equal(postfix.body.resolution.invocation.command_name, "draft");
  assert.deepEqual(postfix.body.resolution.invocation.arguments.positional, ["post value"]);
  assert.equal(postfix.body.resolution.invocation.arguments.flags.mode, "slow");

  const noRefs = renderTextTemplate(
    "Do the fixed browser-safe thing.",
    parseInvocation("/draft keep these args", "draft"),
  );
  assert.equal(noRefs, "Do the fixed browser-safe thing.\n\nArguments:\nkeep these args");
  assert.deepEqual(parseArguments("one --tag=a --tag b -- -z").flags.tag, ["a", "b"]);
  assert.deepEqual(parseArguments("one --tag=a --tag b -- -z").positional, ["one", "-z"]);

  const unfinished = await call(api, {
    action: "resolve",
    path: created.body.command.path,
    slash_text: '/draft "unfinished',
    project_name: "",
    context_id: "",
  });
  assert.equal(unfinished.status, 400);
});

test("scripts, credential fields, forged paths, and unsupported actions are rejected", async () => {
  const api = createCommandsApi({ storage: new MemoryStorage() });
  assert.equal((await save(api, { command_type: "script" })).status, 400);
  assert.equal((await call(api, {
    action: "save",
    project_name: "",
    existing_path: "",
    name: "bad",
    description: "Bad",
    argument_hint: "",
    command_type: "text",
    body: "Text",
    script: "globalThis.pwned = true",
  })).status, 400);
  assert.equal((await call(api, {
    action: "list_effective",
    context_id: "",
    api_key: "must-not-cross",
  })).status, 400);
  assert.equal((await call(api, {
    action: "get",
    path: "../../etc/passwd",
    project_name: "",
  })).status, 404);
  assert.equal((await call(api, {
    action: "delete",
    path: "builtin://commands/new",
    project_name: "",
  })).status, 400);
  assert.equal((await call(api, { action: "execute" })).status, 400);
  assert.equal((await call(api, { action: "list_effective", context_id: "" }, "other")).status, 404);
});

test("corrupt or future storage fails closed and hard limits remain bounded", async () => {
  for (const raw of [
    "{not-json",
    JSON.stringify({ version: 2, commands: [] }),
    JSON.stringify({ version: 1, commands: [{ name: "bad", description: "Bad", argument_hint: "", body: "", script: "x" }] }),
  ]) {
    const storage = new MemoryStorage([[COMMAND_STORAGE_KEY, raw]]);
    const api = createCommandsApi({ storage });
    const result = await call(api, { action: "list_scope", project_name: "" });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.commands, []);
    assert.equal(storage.getItem(COMMAND_STORAGE_KEY), null);
  }

  const api = createCommandsApi({ storage: new MemoryStorage() });
  assert.equal((await save(api, { body: "x".repeat(70_000) })).status, 413);
  assert.equal((await call(api, {
    action: "list_effective",
    context_id: "x".repeat(100_000),
  })).status, 413);

  for (let index = 0; index < 64; index += 1) {
    const result = await save(api, { name: "bounded-" + index });
    assert.equal(result.status, 200);
  }
  assert.equal((await save(api, { name: "bounded-overflow" })).status, 413);
});
