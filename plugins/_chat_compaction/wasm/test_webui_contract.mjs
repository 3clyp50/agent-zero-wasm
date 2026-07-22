import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("bottom composer action opens the plugin through its owned extension point", async () => {
  const action = await read("../extensions/webui/chat-input-bottom-actions-start/compact-button.html");
  assert.match(action, /class="text-button"/);
  assert.match(action, /compactStore\.fetchStats\(\)/);
  assert.match(action, /chat_compaction !== false/);
  assert.match(action, /Wait for Agent Zero to finish/);
});

test("modal content uses the shared modal stack and exposes every terminal transaction state", async () => {
  const modal = await read("../webui/compact-modal.html");
  assert.match(modal, /<html class="compact-chat-modal">/);
  assert.match(modal, /<template x-if="\$store\.compactStore">/);
  assert.match(modal, /data-modal-footer/);
  assert.doesNotMatch(modal, /modal-overlay|modal-container/);
  assert.match(modal, /is-conflict/);
  assert.match(modal, /Newer history preserved/);
  assert.match(modal, /lastResult\?\.type === 'conflict'">↯/);
  assert.doesNotMatch(modal, /cannot be undone|minimum 1,000 tokens/);
});

test("store uses the direct model catalog, strict eligibility, and closes host modal after clearing busy state", async () => {
  const store = await read("../webui/compact-store.js");
  assert.match(store, /store as modelConfigStore/);
  assert.doesNotMatch(store, /globalThis\.Alpine\?\.store/);
  assert.match(store, /compactableCount >= 2/);
  assert.match(store, /tokenCount >= this\.minTokens/);
  assert.match(store, /openSharedModal\(MODAL_PATH/);
  const busyCleared = store.indexOf("this.compacting = false;", store.indexOf("let succeeded = false;"));
  const closeAfter = store.indexOf("if (succeeded) await this.closeModal();", busyCleared);
  assert.ok(busyCleared > 0 && closeAfter > busyCleared);
});

test("visual evidence harness executes the real transactional runtime", async () => {
  const harness = await read("./harness.js");
  assert.match(harness, /import \{ createCompactionRuntime, inspectHistory \} from "\.\/runtime\.js"/);
  for (const state of ["progress", "success", "rollback", "recovery", "conflict"]) {
    assert.match(harness, new RegExp(`requestedState === "${state}"`));
  }
});
