import {
  DEFAULT_RUNTIME_CONFIG,
  normalizeProviderConfig,
} from "./runtime-config.js";

const MAX_RESPONSE_BYTES = 10_000_000;
const safeFetch = globalThis.fetch.bind(globalThis);
const safeJsonParse = JSON.parse.bind(JSON);
const safeJsonStringify = JSON.stringify.bind(JSON);
const safeReplaceAll = Function.call.bind(String.prototype.replaceAll);
const safeResponseText = Function.call.bind(Response.prototype.text);
const safeSlice = Function.call.bind(String.prototype.slice);
const safePostMessage = globalThis.postMessage.bind(globalThis);

let providerConfig = { ...DEFAULT_RUNTIME_CONFIG, apiKey: "" };

async function readBoundedBody(response) {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new Error("Provider response exceeds 10 MB");
  }
  if (!response.body?.getReader) {
    const body = await safeResponseText(response);
    if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES) {
      throw new Error("Provider response exceeds 10 MB");
    }
    return body;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Provider response exceeds 10 MB");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

function mockResponse(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const last = messages.at(-1) || {};
  const message = last.role === "tool"
    ? {
        role: "assistant",
        content: `WASM runtime is working. The Python tool returned:\n\n${last.content || ""}`,
      }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `wasm-demo-call-${messages.length}`,
            type: "function",
            function: {
              name: "run_python",
              arguments: safeJsonStringify({ code: "sum(range(1, 101))" }),
            },
          },
        ],
      };
  return { choices: [{ message }] };
}

async function requestModel(payloadValue) {
  const payload = typeof payloadValue === "string"
    ? safeJsonParse(payloadValue)
    : payloadValue;
  if (!payload || typeof payload !== "object") {
    throw new Error("Provider payload must be a JSON object");
  }
  payload.model = providerConfig.model;
  if (providerConfig.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint) {
    return mockResponse(payload);
  }

  const headers = providerConfig.apiKey
    ? {
        "Content-Type": "application/json",
        Authorization: `Bearer ${providerConfig.apiKey}`,
      }
    : { "Content-Type": "application/json" };
  const response = await safeFetch(providerConfig.endpoint, {
    method: "POST",
    headers,
    body: safeJsonStringify(payload),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  const rawBody = await readBoundedBody(response);
  const body = providerConfig.apiKey
    ? safeReplaceAll(rawBody, providerConfig.apiKey, "[REDACTED]")
    : rawBody;
  if (!response.ok) {
    throw new Error(
      `Provider returned HTTP ${response.status}: ${safeSlice(body, 0, 1_000)}`,
    );
  }
  try {
    return safeJsonParse(body);
  } catch (_error) {
    throw new Error("Provider returned invalid JSON");
  }
}

globalThis.addEventListener("message", async ({ data }) => {
  const id = data?.id;
  try {
    let result;
    if (data?.type === "configure") {
      providerConfig = normalizeProviderConfig(data.config);
      result = {
        endpoint: providerConfig.endpoint,
        model: providerConfig.model,
        maxTurns: providerConfig.maxTurns,
        hasApiKey: Boolean(providerConfig.apiKey),
      };
    } else if (data?.type === "request") {
      result = await requestModel(data.payload);
    } else {
      throw new Error(`Unknown provider action: ${data?.type}`);
    }
    safePostMessage({ type: "result", id, result });
  } catch (error) {
    safePostMessage({
      type: "result",
      id,
      error: error instanceof Error ? error.message : "Provider request failed",
    });
  }
});

safePostMessage({ type: "ready" });
