import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { WASM_SKILL_CATALOG } from "./catalog.js";

test("catalog is fixed, bounded, browser-honest, and credential free", () => {
  assert.deepEqual(WASM_SKILL_CATALOG.map(({ id }) => id), [
    "workspace-files",
    "pyodide-python",
  ]);
  assert.ok(Object.isFrozen(WASM_SKILL_CATALOG));
  for (const skill of WASM_SKILL_CATALOG) {
    assert.match(skill.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(skill.document.length > 300 && skill.document.length < 12_000);
    assert.match(skill.document, /browser|Pyodide|WebAssembly/i);
  }
  assert.doesNotMatch(JSON.stringify(WASM_SKILL_CATALOG), /api[_ -]?key\s*[:=]|token\s*[:=]|password\s*[:=]/i);
});

test("loaded imported-skill controls use the loaded entry binding", async () => {
  const source = await readFile(
    new URL("../webui/config.html", import.meta.url),
    "utf8",
  );
  const storeSource = await readFile(
    new URL("../webui/config-store.js", import.meta.url),
    "utf8",
  );

  assert.match(source, /x-for="entry in selectedSkills"/);
  assert.match(source, /x-show="isImported\(entry\)"/);
  assert.match(source, /removeImportedSkill\(entry\)/);
  assert.doesNotMatch(source, /isImported\(skill\)[\s\S]{0,300}removeImportedSkill\(skill\)/);
  assert.match(storeSource, /\(this\._resolveEntry\(skill\) \|\| skill\)\?\.origin === "Imported in browser"/);
});
