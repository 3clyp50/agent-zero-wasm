import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workerSource = readFileSync(
  new URL("../../../wasm/worker.js", import.meta.url),
  "utf8",
);
const agentSource = readFileSync(
  new URL("../../../wasm/agent.py", import.meta.url),
  "utf8",
);

function occurrenceCount(source, fragment) {
  return source.split(fragment).length - 1;
}

test("fixed worker wiring owns Skills without restoring a generic plugin loader", () => {
  assert.match(
    workerSource,
    /import \{ BrowserSkillsRuntime \} from "\.\.\/plugins\/_skills\/wasm\/runtime\.js";/,
  );
  assert.match(workerSource, /skillsRuntime = new BrowserSkillsRuntime\(\);/);
  assert.match(workerSource, /await Promise\.all\(\[skillsRuntime\.initialize\(\), memoryRuntime\.initialize\(\)\]\);/);
  assert.doesNotMatch(workerSource, /import\(.+plugin|pluginLoader|loadPluginRuntime/i);

  const manifestStart = agentSource.indexOf("_EXTENSION_MANIFEST = {");
  const manifestEnd = agentSource.indexOf("\n_SNAPSHOT_KEYS", manifestStart);
  assert.ok(manifestStart >= 0 && manifestEnd > manifestStart);
  const coreManifest = agentSource.slice(manifestStart, manifestEnd);
  assert.doesNotMatch(coreManifest, /_skills|_memory/);
});

test("prompt hook injects Skills before Memory through one generic bounded hook", () => {
  const hookStart = workerSource.indexOf('"_a0_external_prompt"');
  const hookEnd = workerSource.indexOf('"_a0_external_tool"', hookStart);
  const skillsIndex = workerSource.indexOf("...skillsRuntime.promptMessages", hookStart);
  const memoryIndex = workerSource.indexOf("...memoryRuntime.promptMessages", hookStart);
  assert.ok(hookStart >= 0 && hookEnd > hookStart);
  assert.ok(skillsIndex > hookStart && skillsIndex < hookEnd);
  assert.ok(memoryIndex > skillsIndex && memoryIndex < hookEnd);
  assert.match(agentSource, /external_prompt_hook/);
  assert.doesNotMatch(agentSource, /active_skills|hidden_skills|skills_catalog|skill_messages/i);
});

test("chat lifecycle and mutation guard stay attached to fixed Skills state", () => {
  assert.match(workerSource, /skillsRuntime\.retainContexts\(contextIds\)/);
  assert.match(workerSource, /skillsRuntime\.ensureContext\(started\.context\)/);
  assert.match(workerSource, /endpoint === "plugins\/_skills\/skills_catalog"/);
  assert.match(workerSource, /runtime\.context_status\(_a0_context_id\)/);
  assert.match(workerSource, /contextRunning: contextStatus\.running/);
  assert.match(workerSource, /endpoint === "chat_create"[\s\S]+skillsRuntime\.ensureContext/);
  assert.match(workerSource, /endpoint === "chat_reset"[\s\S]+skillsRuntime\.resetContext/);
  assert.match(workerSource, /endpoint === "chat_remove"[\s\S]+skillsRuntime\.removeContext/);
  assert.equal(
    occurrenceCount(workerSource, "providerMaxTurns = publicConfig.maxTurns"),
    1,
  );
});

test("nudge continuation and chat import remain scoped and failure-atomic", () => {
  assert.match(workerSource, /runtime\.begin_nudge\(_a0_context_id\)/);
  assert.match(workerSource, /type === "nudge_continue"/);
  assert.match(workerSource, /queueCompletion\(started\)/);
  assert.match(workerSource, /completed\.result\?\.cancelled/);
  assert.match(agentSource, /NUDGE_PROMPT = '\{"system_message":"Nudged - continue"\}'/);
  assert.match(agentSource, /if not nudged:[\s\S]+_append_log\(context, "error"/);

  const loadStart = workerSource.indexOf("async function loadChats(chats)");
  const loadEnd = workerSource.indexOf("\nfunction queueCompletion", loadStart);
  const loadSource = workerSource.slice(loadStart, loadEnd);
  const importIndex = loadSource.indexOf("runtime.import_chat");
  const syncIndex = loadSource.indexOf("await syncWorkspace(false)", importIndex);
  const catchIndex = loadSource.indexOf("} catch (error)", syncIndex);
  assert.ok(importIndex >= 0 && syncIndex > importIndex && catchIndex > syncIndex);
  assert.match(loadSource.slice(catchIndex), /runtime\.remove_chat/);
  assert.match(loadSource.slice(catchIndex), /skillsRuntime\.removeContext/);
  assert.match(loadSource.slice(catchIndex), /await syncWorkspace\(false\)/);
});
