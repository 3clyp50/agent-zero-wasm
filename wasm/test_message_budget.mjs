import assert from "node:assert/strict";
import test from "node:test";

import {
  WorkerMessageBudgetError,
  assertWorkerMessageBudget,
  postBoundedWorkerMessage,
} from "./message-budget.js";
import { sanitizeApiResult } from "./worker-output.js";

const limits = Object.freeze({ bytes: 256, nodes: 24, depth: 5 });

test("worker message budget accepts a bounded public result", () => {
  assert.deepEqual(
    assertWorkerMessageBudget({ type: "result", id: 1, result: { ok: true } }, limits),
    { bytes: 40, nodes: 5 },
  );
});

test("worker message budget rejects cumulative string bytes", () => {
  assert.throws(
    () => assertWorkerMessageBudget({ left: "a".repeat(130), right: "b".repeat(130) }, limits),
    WorkerMessageBudgetError,
  );
});

test("worker message budget rejects wide aggregate trees", () => {
  assert.throws(
    () => assertWorkerMessageBudget({ values: Array.from({ length: 24 }, (_, index) => index) }, limits),
    WorkerMessageBudgetError,
  );
});

test("worker message budget rejects deep and cyclic trees", () => {
  const deep = { value: {} };
  let cursor = deep.value;
  for (let index = 0; index < 8; index += 1) cursor = cursor.next = {};
  assert.throws(() => assertWorkerMessageBudget(deep, limits), WorkerMessageBudgetError);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => assertWorkerMessageBudget(cyclic, limits), WorkerMessageBudgetError);
});

test("the default output ceiling is enforced before postMessage and again in main sanitization", () => {
  const oversized = "x".repeat(13 * 1024 * 1024);
  const posted = [];
  assert.throws(
    () => postBoundedWorkerMessage((message) => posted.push(message), { type: "result", result: oversized }),
    WorkerMessageBudgetError,
  );
  assert.equal(posted.length, 0);
  assert.throws(
    () => sanitizeApiResult("example", { status: 200, headers: {}, bodyType: "text", body: oversized }),
    WorkerMessageBudgetError,
  );
});
