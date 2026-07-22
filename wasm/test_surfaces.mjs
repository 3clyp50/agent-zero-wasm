import assert from "node:assert/strict";
import test from "node:test";

test("surface registry and modal rail honor runtime capabilities", async () => {
  globalThis.document = { addEventListener() {} };
  globalThis.runtimeInfo = {
    capabilities: {
      browser: false,
      desktop: false,
      editor: false,
    },
  };
  const {
    getModalSwitchSurfaces,
    getRegisteredSurfaces,
    getSurface,
  } = await import(`../webui/js/surfaces.js?test=${Date.now()}`);

  assert.deepEqual(
    getRegisteredSurfaces().map((surface) => surface.id),
    ["files"],
  );
  assert.equal(getSurface("editor"), null);
  assert.deepEqual(
    getModalSwitchSurfaces({
      surfaceId: "editor",
      title: "Editor",
      icon: "article",
      modalPath: "/plugins/_editor/webui/main.html",
    }).map((surface) => surface.id),
    ["files"],
  );

  globalThis.runtimeInfo = {};
  assert.deepEqual(
    getRegisteredSurfaces().map((surface) => surface.id),
    ["files", "browser", "desktop", "editor"],
  );
});
