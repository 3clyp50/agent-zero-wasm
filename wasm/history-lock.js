const LOCK_PREFIX = "agent-zero-wasm:history:";
const DEFAULT_TIMEOUT_MS = 120_000;
const SAFE_CONTEXT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function lockError(message, name = "HistoryLockError") {
  const error = new Error(message);
  error.name = name;
  return error;
}

function contextKey(value) {
  const context = String(value || "").trim();
  if (!SAFE_CONTEXT.test(context)) throw lockError("Chat context ID is invalid");
  return context;
}

function timeoutValue(value) {
  const timeout = Number(value ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeout) || timeout < 100 || timeout > 10 * 60_000) {
    throw lockError("History lock timeout is invalid");
  }
  return Math.trunc(timeout);
}

export function createHistoryMutationLock({ locks = globalThis.navigator?.locks || null } = {}) {
  const tails = new Map();

  async function fallback(name, operation, { signal, timeoutMs }) {
    const previous = tails.get(name) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    tails.set(name, tail);

    let timeout;
    let abortListener;
    const acquired = new Promise((resolve, reject) => {
      timeout = setTimeout(
        () => reject(lockError("Timed out waiting for chat history", "TimeoutError")),
        timeoutMs,
      );
      abortListener = () => reject(lockError("Chat history operation was aborted", "AbortError"));
      signal?.addEventListener("abort", abortListener, { once: true });
      previous.then(resolve, resolve);
    });
    try {
      await acquired;
      if (signal?.aborted) throw lockError("Chat history operation was aborted", "AbortError");
      return await operation();
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortListener);
      release();
      if (tails.get(name) === tail) {
        tail.finally(() => {
          if (tails.get(name) === tail) tails.delete(name);
        });
      }
    }
  }

  async function native(name, operation, { signal, timeoutMs }) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort("timeout"), timeoutMs);
    const abortListener = () => controller.abort("aborted");
    signal?.addEventListener("abort", abortListener, { once: true });
    try {
      return await locks.request(
        name,
        { mode: "exclusive", signal: controller.signal },
        async () => {
          if (signal?.aborted) throw lockError("Chat history operation was aborted", "AbortError");
          return operation();
        },
      );
    } catch (error) {
      if (controller.signal.aborted) {
        throw lockError(
          signal?.aborted ? "Chat history operation was aborted" : "Timed out waiting for chat history",
          signal?.aborted ? "AbortError" : "TimeoutError",
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortListener);
    }
  }

  return Object.freeze({
    run(contextId, operation, options = {}) {
      const context = contextKey(contextId);
      if (typeof operation !== "function") throw lockError("History lock operation is invalid");
      const settings = {
        signal: options.signal || null,
        timeoutMs: timeoutValue(options.timeoutMs),
      };
      if (settings.signal?.aborted) {
        return Promise.reject(lockError("Chat history operation was aborted", "AbortError"));
      }
      const name = `${LOCK_PREFIX}${context}`;
      return locks?.request
        ? native(name, operation, settings)
        : fallback(name, operation, settings);
    },
  });
}

export const historyMutationLock = createHistoryMutationLock();
