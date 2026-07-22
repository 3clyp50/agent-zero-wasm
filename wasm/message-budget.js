const encoder = new TextEncoder();

export const WORKER_MESSAGE_LIMITS = Object.freeze({
  bytes: 12 * 1024 * 1024,
  nodes: 50_000,
  depth: 24,
});

export class WorkerMessageBudgetError extends Error {
  constructor() {
    super("Worker output exceeded the browser safety budget");
    this.name = "WorkerMessageBudgetError";
  }
}

function fail() {
  throw new WorkerMessageBudgetError();
}

export function assertWorkerMessageBudget(value, limits = WORKER_MESSAGE_LIMITS) {
  const maximumBytes = Number(limits?.bytes);
  const maximumNodes = Number(limits?.nodes);
  const maximumDepth = Number(limits?.depth);
  if (
    !Number.isSafeInteger(maximumBytes) || maximumBytes < 1
    || !Number.isSafeInteger(maximumNodes) || maximumNodes < 1
    || !Number.isSafeInteger(maximumDepth) || maximumDepth < 1
  ) fail();

  let bytes = 0;
  let nodes = 0;
  const seen = new WeakSet();
  const stack = [[value, 0]];
  const addBytes = (count) => {
    bytes += count;
    if (!Number.isSafeInteger(bytes) || bytes > maximumBytes) fail();
  };

  while (stack.length) {
    const [item, depth] = stack.pop();
    nodes += 1;
    if (nodes > maximumNodes || depth > maximumDepth) fail();
    if (item == null || typeof item === "boolean") {
      addBytes(4);
      continue;
    }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) fail();
      addBytes(16);
      continue;
    }
    if (typeof item === "string") {
      addBytes(encoder.encode(item).byteLength);
      continue;
    }
    if (typeof item !== "object") fail();
    if (item instanceof ArrayBuffer) {
      addBytes(item.byteLength);
      continue;
    }
    if (ArrayBuffer.isView(item)) {
      addBytes(item.byteLength);
      continue;
    }
    if (seen.has(item)) fail();
    seen.add(item);
    if (Array.isArray(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1) {
        stack.push([item[index], depth + 1]);
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) fail();
    const entries = Object.entries(item);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, child] = entries[index];
      addBytes(encoder.encode(key).byteLength);
      stack.push([child, depth + 1]);
    }
  }
  return Object.freeze({ bytes, nodes });
}

export function postBoundedWorkerMessage(postMessage, message, transfer = []) {
  if (typeof postMessage !== "function") fail();
  assertWorkerMessageBudget(message);
  postMessage(message, transfer);
}
