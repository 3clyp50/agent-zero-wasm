import assert from "node:assert/strict";
import test from "node:test";

import { importExtensionModules } from "./extension-imports.js";

test("one broken JS extension cannot suppress ordered siblings", async () => {
  const errors = [];
  const modules = await importExtensionModules(["/first.js", "/broken.js", "/last.js"], {
    importer: async (path) => {
      if (path === "/broken.js") throw new Error("synthetic import failure");
      if (path === "/first.js") await Promise.resolve();
      return { default: path };
    },
    report: (path, error) => errors.push([path, error.message]),
  });
  assert.deepEqual(modules.map(({ path }) => path), ["/first.js", "/last.js"]);
  assert.deepEqual(errors, [["/broken.js", "synthetic import failure"]]);
});
