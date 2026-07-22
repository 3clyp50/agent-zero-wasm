import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  BrowserMemoryRuntime,
  MEMORY_STATE_VERSION,
  MEMORY_TOOL_SCHEMAS,
  MAX_MEMORY_COUNT,
  normalizeEnvelope,
} from "./runtime.js";

class MemoryStorage {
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

function deterministicRuntime(storage = new MemoryStorage()) {
  let id = 0;
  let tick = 0;
  return new BrowserMemoryRuntime({
    storage,
    idFactory: () => (++id).toString(16).padStart(32, "0"),
    now: () => new Date(Date.UTC(2026, 6, 22, 0, 0, 0, tick++)).toISOString(),
  });
}

test("versioned browser-local envelope persists strict CRUD and inherited dashboard shapes", async () => {
  const storage = new MemoryStorage();
  const runtime = deterministicRuntime(storage);
  await runtime.initialize();
  assert.deepEqual(await runtime.handleDashboard({ action: "get_memory_subdirs" }), {
    success: true,
    subdirs: ["default"],
  });
  assert.deepEqual(
    await runtime.handleDashboard({ action: "get_current_memory_subdir", context_id: "any" }),
    { success: true, memory_subdir: "default" },
  );

  const first = await runtime.handleDashboard({
    action: "save",
    memory_subdir: "default",
    text: "Violet browser workspace facts stay explicit.",
    area: "main",
    tags: ["browser", "explicit"],
    metadata: { topic: "wasm", priority: 2, reviewed: true },
  });
  const second = await runtime.handleDashboard({
    action: "import",
    content_full: "Amber solution uses bounded lexical overlap.",
    area: "solutions",
  });
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(storage.value.version, MEMORY_STATE_VERSION);
  assert.equal(storage.value.subdir, "default");
  assert.equal(storage.value.items.length, 2);
  assert.equal(storage.value.items[0].metadata.topic, "wasm");

  const search = await runtime.handleDashboard({
    action: "search",
    memory_subdir: "default",
    area: "solutions",
    search: "amber lexical",
    limit: "10",
    threshold: "0.5",
  });
  assert.equal(search.success, true);
  assert.equal(search.total_count, 1);
  assert.equal(search.total_db_count, 2);
  assert.equal(search.knowledge_count, 0);
  assert.equal(search.conversation_count, 1);
  assert.equal(search.memories[0].id, second.memory.id);
  assert.equal(search.memories[0].lexical_score, 1);
  assert.deepEqual(Object.keys(search.memories[0]).sort(), [
    "area",
    "consolidation_action",
    "content_full",
    "file_type",
    "id",
    "knowledge_source",
    "lexical_score",
    "metadata",
    "source_file",
    "tags",
    "timestamp",
  ]);

  const edited = structuredClone(first.memory);
  edited.content_full = "Violet browser memory edited through the dashboard.";
  edited.area = "fragments";
  const updated = await runtime.handleDashboard({
    action: "update",
    memory_subdir: "default",
    original: first.memory,
    edited,
  });
  assert.equal(updated.success, true);
  assert.equal(updated.memory.area, "fragments");
  assert.match(updated.memory.content_full, /edited/);
  assert.equal(updated.memory.metadata.topic, "wasm");

  const restored = deterministicRuntime(storage);
  await restored.initialize();
  assert.equal(restored.memories.length, 2);
  assert.equal((await restored.handleDashboard({
    action: "delete",
    memory_id: first.memory.id,
  })).success, true);
  const bulk = await restored.handleDashboard({
    action: "bulk_delete",
    memory_ids: [second.memory.id],
  });
  assert.equal(bulk.deleted_count, 1);
  assert.deepEqual(restored.memories, []);
});

test("corrupt or wrong-version memory envelopes fail closed", async () => {
  const malformed = {
    version: MEMORY_STATE_VERSION,
    subdir: "default",
    items: [{ id: "unsafe", area: "main", text: "poison" }],
  };
  assert.deepEqual(normalizeEnvelope(malformed), []);
  assert.deepEqual(normalizeEnvelope({ ...malformed, version: 99 }), []);
  assert.deepEqual(normalizeEnvelope({ ...malformed, subdir: "host" }), []);

  for (const value of [malformed, { ...malformed, version: 99 }, { poison: true }]) {
    const storage = new MemoryStorage(value);
    const runtime = deterministicRuntime(storage);
    await runtime.initialize();
    assert.deepEqual(runtime.memories, []);
    assert.equal(storage.saves, 0, "rejection must not overwrite unrelated browser state");
  }
});

test("bounded JSON-style imports commit atomically", async () => {
  const storage = new MemoryStorage();
  const runtime = deterministicRuntime(storage);
  await runtime.initialize();
  const imported = await runtime.handleDashboard({
    action: "import",
    memories: [
      { content: "Violet imported note.", area: "main", tags: ["import"] },
      { content_full: "Amber imported solution.", area: "solutions", metadata: { source: "json" } },
    ],
  });
  assert.equal(imported.success, true);
  assert.equal(imported.imported_count, 2);
  assert.equal(storage.saves, 1);

  const exported = await runtime.handleDashboard({ action: "search" });
  const roundTripStorage = new MemoryStorage();
  const roundTrip = deterministicRuntime(roundTripStorage);
  await roundTrip.initialize();
  const roundTripResult = await roundTrip.handleDashboard({
    action: "import",
    memories: exported.memories,
  });
  assert.equal(roundTripResult.success, true);
  assert.equal(roundTripResult.imported_count, 2);
  assert.equal(
    roundTrip.memories.find(({ text }) => text === "Amber imported solution.").metadata.source,
    "json",
  );

  const rejected = await runtime.handleDashboard({
    action: "import",
    memories: [
      { content: "This item would be valid." },
      { content: "This item invalidates the batch.", area: "host" },
    ],
  });
  assert.equal(rejected.success, false);
  assert.equal(runtime.memories.length, 2);
  assert.equal(storage.saves, 1, "invalid imports must not partially commit");
  assert.equal((await runtime.handleDashboard({
    action: "import",
    memories: Array(51).fill({ content: "too many" }),
  })).success, false);
});

test("lexical ranking has real threshold semantics, stable ties, filters, and bounded recall", async () => {
  const runtime = deterministicRuntime();
  await runtime.initialize();
  const exact = await runtime.save({ text: "Violet browser parity", area: "main" });
  const partialA = await runtime.save({ text: "Violet browser note", area: "fragments" });
  const partialB = await runtime.save({ text: "Violet browser record", area: "fragments" });
  const unrelated = await runtime.save({
    text: "Amber cooking temperatures and ceramic glaze ratios.",
    area: "solutions",
  });

  assert.deepEqual(
    runtime.search({ query: "violet browser parity", threshold: 1, limit: 10 })
      .map(({ entry }) => entry.id),
    [exact.id],
  );
  const broad = runtime.search({ query: "violet browser parity", threshold: 0.6, limit: 10 });
  assert.deepEqual(
    broad.map(({ entry }) => entry.id),
    [exact.id, partialA.id, partialB.id],
    "equal scores use ascending stable IDs",
  );
  assert.ok(broad[0].score > broad[1].score);
  assert.deepEqual(
    runtime.search({
      query: "violet browser parity",
      area: "fragments",
      threshold: 0.6,
      limit: 10,
    }).map(({ entry }) => entry.id),
    [partialA.id, partialB.id],
  );

  const before = runtime.memories.length;
  const prompts = runtime.promptMessages("violet browser parity");
  assert.equal(runtime.memories.length, before, "recall must never create memories");
  assert.equal(prompts.length, 3);
  assert.match(prompts[0].content, /Browser-local lexical memory/);
  assert.match(prompts[0].content, /explicitly saved user note/);
  assert.match(prompts[0].content, /Violet browser parity/);
  assert.doesNotMatch(JSON.stringify(prompts), new RegExp(unrelated.text));
  assert.deepEqual(runtime.promptMessages("quartz unrelated query"), []);
});

test("explicit memory tools save, load, and delete without covert writes", async () => {
  const storage = new MemoryStorage();
  const runtime = deterministicRuntime(storage);
  await runtime.initialize();
  assert.deepEqual(MEMORY_TOOL_SCHEMAS.map((tool) => tool.function.name), [
    "memory_save",
    "memory_load",
    "memory_delete",
  ]);
  assert.doesNotMatch(
    JSON.stringify(MEMORY_TOOL_SCHEMAS),
    /api[_ -]?key|password|credential|bearer/i,
  );

  const saved = await runtime.handleTool("memory_save", {
    text: "Violet browser tool memory.",
    area: "main",
    tags: ["tool"],
  });
  assert.match(saved, /^Saved browser-local memory mem-/);
  const memoryId = runtime.memories[0].id;
  const loaded = await runtime.handleTool("memory_load", {
    query: "violet browser",
    threshold: 1,
    limit: 5,
  });
  assert.match(loaded, new RegExp(memoryId));
  assert.match(loaded, /Violet browser tool memory\./);
  assert.equal(runtime.memories.length, 1);
  assert.match(
    await runtime.handleTool("memory_delete", { ids: [memoryId] }),
    /Deleted 1/,
  );
  assert.deepEqual(runtime.memories, []);
});

test("count, text, metadata, tags, and total-byte limits reject atomically", async () => {
  const invalidRuntime = deterministicRuntime();
  await invalidRuntime.initialize();
  for (const input of [
    { text: "" },
    { text: "x".repeat(12_001) },
    { text: "valid", area: "host" },
    { text: "valid", metadata: { "bad key": "x" } },
    { text: "valid", metadata: { nested: { no: true } } },
    { text: "valid", tags: Array(17).fill("x") },
  ]) await assert.rejects(() => invalidRuntime.save(input));
  assert.deepEqual(invalidRuntime.memories, []);

  const countRuntime = deterministicRuntime();
  await countRuntime.initialize();
  for (let index = 0; index < MAX_MEMORY_COUNT; index += 1) {
    await countRuntime.save({ text: `bounded ${index}` });
  }
  await assert.rejects(
    () => countRuntime.save({ text: "overflow" }),
    /count limit/,
  );
  assert.equal(countRuntime.memories.length, MAX_MEMORY_COUNT);

  const byteRuntime = deterministicRuntime();
  await byteRuntime.initialize();
  let rejected = false;
  for (let index = 0; index < 50; index += 1) {
    try {
      await byteRuntime.save({ text: `${index}`.padEnd(12_000, "x") });
    } catch (error) {
      assert.match(error.message, /byte limit/);
      rejected = true;
      break;
    }
  }
  assert.equal(rejected, true);
  assert.ok(byteRuntime.memories.length > 0 && byteRuntime.memories.length < 50);
});

test("plugin contract and browser-owned extension hooks stay honest", async () => {
  const runtime = deterministicRuntime();
  await runtime.initialize();
  assert.equal(runtime.pluginManifest().name, "_memory");
  assert.deepEqual(runtime.handlePluginAction({ action: "get_default_config" }).data, {
    memory_subdir: "default",
    storage: "browser-local",
    search: "lexical-token-overlap",
    automatic_memorization: false,
  });

  const mainEntry = await readFile(
    new URL("../extensions/webui/_sidebar-quick-actions-main-start/memory-entry.html", import.meta.url),
    "utf8",
  );
  const dropdownEntry = await readFile(
    new URL("../extensions/webui/sidebar-quick-actions-dropdown-start/memory-entry.html", import.meta.url),
    "utf8",
  );
  for (const entry of [mainEntry, dropdownEntry]) {
    assert.match(entry, /capabilities\?\.memory !== false/);
    assert.match(entry, /\/plugins\/_memory\/webui\/memory-dashboard\.html/);
  }
  assert.doesNotMatch(mainEntry, /#dashboard|x-move-after/);
  assert.match(dropdownEntry, /\$store\.sidebar\.menuClose\(\)/);
  assert.doesNotMatch(dropdownEntry, /dropdownOpen/);
});
