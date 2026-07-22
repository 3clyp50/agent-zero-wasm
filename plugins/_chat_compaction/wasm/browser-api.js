let binding = null;

const REQUIRED_METHODS = Object.freeze([
  "getContextId",
  "readHistory",
  "writeHistory",
  "summarize",
  "runExclusive",
]);

export function registerChatCompactionBinding(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Chat compaction binding must be an object");
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof candidate[method] !== "function") {
      throw new Error(`Chat compaction binding is missing ${method}`);
    }
  }
  binding = Object.freeze(Object.fromEntries(
    REQUIRED_METHODS.map((method) => [method, candidate[method].bind(candidate)]),
  ));
  return binding;
}

export function getChatCompactionBinding() {
  return binding;
}

export function clearChatCompactionBindingForTesting() {
  binding = null;
}
