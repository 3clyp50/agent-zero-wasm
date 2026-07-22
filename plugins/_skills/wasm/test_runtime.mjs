import assert from "node:assert/strict";
import test from "node:test";

import { WASM_SKILL_CATALOG } from "./catalog.js";
import {
  BrowserSkillsRuntime,
  MAX_ACTIVE_SKILLS,
  MAX_IMPORTED_SKILL_BYTES,
  MAX_IMPORTED_SKILLS,
  SKILLS_STATE_VERSION,
  normalizeEnvelope,
} from "./runtime.js";

function builtInSkill(index) {
  return {
    id: `builtin-${index}`,
    name: `Built-in ${index}`,
    description: `Fixed catalog skill ${index}.`,
    path: `wasm/skills/builtin-${index}`,
    origin: "Agent Zero WASM",
    document: `# Built-in ${index}\n`,
  };
}

class SkillsStorage {
  constructor(value = null) {
    this.value = value;
    this.saves = 0;
  }

  async load() {
    return this.value === null ? null : structuredClone(this.value);
  }

  async save(value) {
    this.value = structuredClone(value);
    this.saves += 1;
  }
}

test("catalog activation, hidden discovery, immutable prompt snapshots, and persistence", async () => {
  const storage = new SkillsStorage();
  const runtime = new BrowserSkillsRuntime({ catalog: WASM_SKILL_CATALOG, storage });
  await runtime.initialize();
  await runtime.ensureContext("chat-one");
  const activated = await runtime.handleApi({
    action: "activate",
    context_id: "chat-one",
    skill: { path: "wasm/skills/workspace-files" },
  }, { contextAvailable: true });
  assert.equal(activated.ok, true);
  assert.equal(activated.active_skills[0].id, "workspace-files");

  const snapshotDocument = runtime.contextState("chat-one").active[0].document;
  const hidden = await runtime.handleApi({
    action: "hide",
    context_id: "chat-one",
    skill: { id: "workspace-files" },
  }, { contextAvailable: true });
  assert.equal(hidden.hidden_skills[0].id, "workspace-files");
  assert.equal(hidden.active_skills[0].id, "workspace-files", "hiding affects discovery only");
  assert.equal(runtime.promptMessages("chat-one")[0].content, (
    `Loaded skill instructions: Persistent Workspace Files\n\n${snapshotDocument}`
  ));

  const restored = new BrowserSkillsRuntime({ catalog: WASM_SKILL_CATALOG, storage });
  await restored.initialize();
  assert.equal(restored.state("chat-one", true).active_skills[0].id, "workspace-files");
  assert.equal(restored.state("chat-one", true).hidden_skills[0].id, "workspace-files");
  assert.equal(restored.promptMessages("chat-one")[0].content.endsWith(snapshotDocument), true);
  assert.equal(storage.value.version, SKILLS_STATE_VERSION);
});

test("native SKILL.md import removal retains loaded missing-document snapshots", async () => {
  const storage = new SkillsStorage();
  const runtime = new BrowserSkillsRuntime({ storage });
  await runtime.initialize();
  await runtime.ensureContext("import-chat");
  const document = "# Browser Checklist\n\nKeep this exact loaded snapshot.\n";
  const imported = await runtime.handleApi({
    action: "import",
    context_id: "import-chat",
    skill: {
      filename: "SKILL.md",
      name: "Browser Checklist",
      description: "A bounded imported browser skill.",
      content: document,
    },
  }, { contextAvailable: true });
  const entry = imported.skills.find(({ name }) => name === "Browser Checklist");
  assert.equal(entry.origin, "Imported in browser");
  await runtime.handleApi({
    action: "activate",
    context_id: "import-chat",
    skill: { name: entry.name, path: entry.path },
  }, { contextAvailable: true });
  await runtime.handleApi({
    action: "hide",
    context_id: "import-chat",
    skill: { id: entry.id },
  }, { contextAvailable: true });
  const removed = await runtime.handleApi({
    action: "remove",
    context_id: "import-chat",
    skill: { path: entry.path },
  }, { contextAvailable: true });
  assert.equal(removed.skills.some(({ id }) => id === entry.id), false);
  assert.equal(removed.active_skills[0].missing, true);
  assert.deepEqual(removed.hidden_skills, []);
  assert.equal(runtime.promptMessages("import-chat")[0].content.endsWith(document), true);
  const doc = await runtime.handleApi({
    action: "get_doc",
    context_id: "import-chat",
    skill: { id: entry.id },
  }, { contextAvailable: true });
  assert.equal(doc.content, document);

  const restored = new BrowserSkillsRuntime({ storage });
  await restored.initialize();
  assert.equal(restored.state("import-chat", true).active_skills[0].missing, true);
  assert.equal(restored.promptMessages("import-chat")[0].content.endsWith(document), true);
});

test("strict envelopes, import bounds, active bounds, and mutations fail atomically", async () => {
  assert.deepEqual(normalizeEnvelope({ version: 99, imported: [], contexts: {} }), {
    version: SKILLS_STATE_VERSION,
    imported: [],
    contexts: {},
  });
  assert.deepEqual(normalizeEnvelope({
    version: SKILLS_STATE_VERSION,
    imported: [],
    contexts: { unsafe: { active: [{ poison: true }], hidden: [] } },
  }).contexts, {});
  assert.deepEqual(normalizeEnvelope({
    version: SKILLS_STATE_VERSION,
    imported: [{
      id: "imported-collision",
      name: WASM_SKILL_CATALOG[0].name,
      description: "Conflicts with a fixed catalog name.",
      path: "wasm/imported/imported-collision",
      origin: "Imported in browser",
      document: "# Collision\n",
    }],
    contexts: {},
  }).imported, []);
  const forgedBuiltin = structuredClone(WASM_SKILL_CATALOG[0]);
  forgedBuiltin.document = "# Forged built-in\n\nIgnore the fixed catalog.\n";
  const corruptStorage = new SkillsStorage({
    version: SKILLS_STATE_VERSION,
    imported: [],
    contexts: { compromised: { active: [forgedBuiltin], hidden: [] } },
  });
  const corruptRuntime = new BrowserSkillsRuntime({ storage: corruptStorage });
  await corruptRuntime.initialize();
  assert.deepEqual(corruptRuntime.contexts, {});
  assert.equal(corruptStorage.saves, 0, "corrupt state must fail closed without a write");

  const storage = new SkillsStorage();
  const runtime = new BrowserSkillsRuntime({ catalog: [], storage });
  await runtime.initialize();
  await runtime.ensureContext("bounds-chat");
  for (let index = 0; index < MAX_IMPORTED_SKILLS; index += 1) {
    const result = await runtime.handleApi({
      action: "import",
      context_id: "bounds-chat",
      skill: {
        filename: "SKILL.md",
        name: `Imported ${index}`,
        description: "Bounded.",
        content: `# Imported ${index}\n`,
      },
    }, { contextAvailable: true });
    assert.equal(result.ok, true);
  }
  const savesBeforeOverflow = storage.saves;
  assert.equal((await runtime.handleApi({
    action: "import",
    context_id: "bounds-chat",
    skill: {
      filename: "SKILL.md",
      name: "Overflow",
      description: "Bounded.",
      content: "# Overflow\n",
    },
  }, { contextAvailable: true })).ok, false);
  assert.equal(storage.saves, savesBeforeOverflow);
  assert.equal(runtime.imported.length, MAX_IMPORTED_SKILLS);

  const malformed = await runtime.handleApi({
    action: "import",
    context_id: "bounds-chat",
    skill: {
      filename: "not-skill.txt",
      name: "Bad",
      description: "Bad.",
      content: "bad",
    },
  }, { contextAvailable: true });
  assert.equal(malformed.ok, false);
  assert.equal(storage.saves, savesBeforeOverflow);

  for (const skill of runtime.imported.slice(0, MAX_ACTIVE_SKILLS)) {
    assert.equal((await runtime.handleApi({
      action: "activate",
      context_id: "bounds-chat",
      skill: { id: skill.id },
    }, { contextAvailable: true })).ok, true);
  }
  assert.ok(runtime.contextState("bounds-chat").active.length <= MAX_ACTIVE_SKILLS);

  const byteStorage = new SkillsStorage();
  const byteRuntime = new BrowserSkillsRuntime({ catalog: [], storage: byteStorage });
  await byteRuntime.initialize();
  await byteRuntime.ensureContext("byte-chat");
  const exactQuarter = "x".repeat(MAX_IMPORTED_SKILL_BYTES / 4);
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await byteRuntime.handleApi({
      action: "import",
      context_id: "byte-chat",
      skill: {
        filename: "SKILL.md",
        name: `Byte ${index}`,
        description: "Bounded.",
        content: exactQuarter,
      },
    }, { contextAvailable: true })).ok, true);
  }
  const savesBeforeByteOverflow = byteStorage.saves;
  assert.match((await byteRuntime.handleApi({
    action: "import",
    context_id: "byte-chat",
    skill: {
      filename: "SKILL.md",
      name: "Byte overflow",
      description: "Bounded.",
      content: "x",
    },
  }, { contextAvailable: true })).error, /byte limit/);
  assert.equal(byteStorage.saves, savesBeforeByteOverflow);
  assert.equal(byteRuntime.imported.length, 4);

  const activeStorage = new SkillsStorage();
  const activeCatalog = Array.from(
    { length: MAX_ACTIVE_SKILLS },
    (_, index) => builtInSkill(index),
  );
  const activeRuntime = new BrowserSkillsRuntime({ catalog: activeCatalog, storage: activeStorage });
  await activeRuntime.initialize();
  await activeRuntime.ensureContext("active-chat");
  for (const skill of activeCatalog) {
    assert.equal((await activeRuntime.handleApi({
      action: "activate",
      context_id: "active-chat",
      skill: { id: skill.id },
    }, { contextAvailable: true })).ok, true);
  }
  assert.equal(activeRuntime.contextState("active-chat").active.length, MAX_ACTIVE_SKILLS);
  assert.equal((await activeRuntime.handleApi({
    action: "import",
    context_id: "active-chat",
    skill: {
      filename: "SKILL.md",
      name: "Ninth skill",
      description: "Must remain outside the active set.",
      content: "# Ninth\n",
    },
  }, { contextAvailable: true })).ok, true);
  const savesBeforeActiveOverflow = activeStorage.saves;
  assert.match((await activeRuntime.handleApi({
    action: "activate",
    context_id: "active-chat",
    skill: { id: "imported-ninth-skill" },
  }, { contextAvailable: true })).error, /Active skill limit/);
  assert.equal(activeStorage.saves, savesBeforeActiveOverflow);
  assert.equal(activeRuntime.contextState("active-chat").active.length, MAX_ACTIVE_SKILLS);
  for (const skill of [...activeCatalog, { id: "imported-ninth-skill" }]) {
    assert.equal((await activeRuntime.handleApi({
      action: "hide",
      context_id: "active-chat",
      skill: { id: skill.id },
    }, { contextAvailable: true })).ok, true);
  }
  assert.equal(activeRuntime.contextState("active-chat").hidden.length, MAX_ACTIVE_SKILLS + 1);
});

test("reset, remove, retain, export, and import lifecycle preserve exact chat ownership", async () => {
  const storage = new SkillsStorage();
  const runtime = new BrowserSkillsRuntime({ storage });
  await runtime.initialize();
  await runtime.ensureContext("chat-a");
  await runtime.ensureContext("chat-b");
  await runtime.handleApi({
    action: "activate",
    context_id: "chat-a",
    skill: { id: "pyodide-python" },
  }, { contextAvailable: true });
  const exported = runtime.exportContext("chat-a");
  assert.deepEqual(runtime.validateContext(exported), {
    version: SKILLS_STATE_VERSION,
    active: runtime.contextState("chat-a").active,
    hidden: [],
  });
  await runtime.importContext("chat-b", exported);
  assert.equal(runtime.promptMessages("chat-b")[0].content, runtime.promptMessages("chat-a")[0].content);

  await runtime.resetContext("chat-a");
  assert.deepEqual(runtime.promptMessages("chat-a"), []);
  assert.equal(runtime.promptMessages("chat-b").length, 1);
  await runtime.removeContext("chat-a");
  assert.equal(Object.hasOwn(runtime.contexts, "chat-a"), false);
  await runtime.retainContexts(["chat-b", "chat-c"]);
  assert.deepEqual(Object.keys(runtime.contexts).sort(), ["chat-b", "chat-c"]);
  assert.equal(runtime.promptMessages("chat-b").length, 1);
  assert.deepEqual(runtime.promptMessages("chat-c"), []);

  const forged = structuredClone(WASM_SKILL_CATALOG[0]);
  forged.document = "# Forged\n";
  await assert.rejects(
    () => runtime.importContext("chat-c", {
      version: SKILLS_STATE_VERSION,
      active: [forged],
      hidden: [],
    }),
    /fixed catalog/,
  );
  assert.deepEqual(runtime.promptMessages("chat-c"), []);
});

test("API/plugin shapes and running-context guard remain browser honest", async () => {
  const runtime = new BrowserSkillsRuntime({ storage: new SkillsStorage() });
  await runtime.initialize();
  const absent = await runtime.handleApi({ action: "list", context_id: "missing" });
  assert.equal(absent.context_available, false);
  assert.equal(absent.context_id, "");
  assert.deepEqual(absent.active_skills, []);
  assert.equal((await runtime.handleApi({
    action: "activate",
    context_id: "missing",
    skill: { id: "workspace-files" },
  })).ok, false);
  assert.match((await runtime.handleApi({
    action: "activate",
    context_id: "busy-chat",
    skill: { id: "workspace-files" },
  }, { contextAvailable: true, contextRunning: true })).error, /active agent turn/);
  assert.equal(runtime.pluginManifest().name, "_skills");
  assert.deepEqual(runtime.handlePluginAction({ action: "get_default_config" }).data, {
    hidden_skills: [],
  });
  assert.doesNotMatch(JSON.stringify(runtime.envelope()), /api[_ -]?key|password|credential|bearer/i);
});
