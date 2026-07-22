import assert from "node:assert/strict";
import test from "node:test";

import { createHistoryMutationLock } from "./history-lock.js";

test("same-page fallback serializes per-context mutations and releases after failure", async () => {
  const lock = createHistoryMutationLock({ locks: null });
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const first = lock.run("chat-a", async () => {
    events.push("first-start");
    await firstGate;
    events.push("first-end");
    throw new Error("expected");
  });
  const second = lock.run("chat-a", async () => events.push("second"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["first-start"]);
  releaseFirst();
  await assert.rejects(first, /expected/);
  await second;
  assert.deepEqual(events, ["first-start", "first-end", "second"]);
});

test("different contexts do not block each other", async () => {
  const lock = createHistoryMutationLock({ locks: null });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = lock.run("chat-a", () => gate);
  let ran = false;
  await lock.run("chat-b", async () => { ran = true; });
  assert.equal(ran, true);
  release();
  await first;
});

test("an ordinary message waits for compaction and appends to the compacted history", async () => {
  const lock = createHistoryMutationLock({ locks: null });
  const state = { history: ["old user", "old assistant"] };
  let releaseSummary;
  const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
  const compact = lock.run("chat-a", async () => {
    await summaryGate;
    state.history = ["compacted summary"];
  });
  const message = lock.run("chat-a", async () => {
    state.history.push("new user", "new assistant");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.history, ["old user", "old assistant"]);
  releaseSummary();
  await Promise.all([compact, message]);
  assert.deepEqual(state.history, ["compacted summary", "new user", "new assistant"]);
});

test("native lock path uses one fixed same-origin name and bounded cancellation", async () => {
  const calls = [];
  const locks = {
    async request(name, options, operation) {
      calls.push({ name, options });
      return operation();
    },
  };
  const lock = createHistoryMutationLock({ locks });
  assert.equal(await lock.run("chat-a", async () => "ok", { timeoutMs: 500 }), "ok");
  assert.equal(calls[0].name, "agent-zero-wasm:history:chat-a");
  assert.equal(calls[0].options.mode, "exclusive");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(lock.run("chat-a", async () => {}, { signal: controller.signal }), { name: "AbortError" });
});
