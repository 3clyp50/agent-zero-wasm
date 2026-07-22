import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DEFAULT_RUNTIME_CONFIG,
  browserProviderCapability,
  deriveChatCompletionsEndpoint,
  runtimeSelectionFromPlan,
} from "./runtime-config.js";

test("browser runtime maps only explicit OpenAI-compatible chat transports", () => {
  assert.equal(
    deriveChatCompletionsEndpoint("openai"),
    "https://api.openai.com/v1/chat/completions",
  );
  assert.equal(
    deriveChatCompletionsEndpoint("other", "https://models.example/v1/"),
    "https://models.example/v1/chat/completions",
  );
  assert.equal(deriveChatCompletionsEndpoint("wasm"), DEFAULT_RUNTIME_CONFIG.endpoint);
  assert.throws(() => deriveChatCompletionsEndpoint("anthropic"), /not supported/);
  assert.throws(
    () => deriveChatCompletionsEndpoint("other", "http://host.docker.internal:8080/v1"),
    /Docker host aliases/,
  );

  assert.equal(browserProviderCapability({
    kind: "chat",
    slot: "main",
    provider: { id: "openrouter" },
    model: {},
  }).available, true);
  assert.equal(browserProviderCapability({
    kind: "embedding",
    slot: "embedding",
    provider: { id: "openai" },
    model: {},
  }).available, false);
  assert.equal(browserProviderCapability({
    kind: "chat",
    slot: "main",
    provider: { id: "codex_oauth" },
    model: {},
  }).available, false);
});

test("runtime plans are public, executable, and map atomically to both workers", () => {
  const selection = runtimeSelectionFromPlan({
    executable: true,
    slots: {
      main: {
        executable: true,
        provider: "openrouter",
        model: "openai/gpt-test",
        api_base: "",
      },
    },
  });
  assert.deepEqual(selection, {
    publicConfig: {
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      model: "openai/gpt-test",
      maxTurns: 8,
    },
    providerConfig: {
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      model: "openai/gpt-test",
      maxTurns: 8,
      provider: "openrouter",
    },
  });

  assert.throws(
    () => runtimeSelectionFromPlan({ executable: false, slots: {} }),
    /cannot execute/,
  );
  assert.throws(
    () => runtimeSelectionFromPlan({
      executable: true,
      api_key: "must-never-cross",
      slots: { main: { executable: true, provider: "wasm", model: "offline" } },
    }),
    /must not contain credentials/,
  );
});

test("dedicated Worker disables Pyodide JSPI before import", async () => {
  const source = await readFile(new URL("./worker.js", import.meta.url), "utf8");
  const disableSuspending = source.indexOf("delete WebAssembly.Suspending;");
  const disablePromising = source.indexOf("delete WebAssembly.promising;");
  const dynamicImport = source.indexOf("await import(`${PYODIDE_BASE}pyodide.mjs`)");

  assert.ok(disableSuspending >= 0);
  assert.ok(disablePromising > disableSuspending);
  assert.ok(dynamicImport > disablePromising);
  assert.match(
    source.slice(dynamicImport),
    /loadPyodide\(\{[\s\S]*indexURL: PYODIDE_BASE,[\s\S]*enableRunUntilComplete: false,[\s\S]*\}\)/,
  );
});
