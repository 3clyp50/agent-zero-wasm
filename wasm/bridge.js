import {
  DEFAULT_RUNTIME_CONFIG,
  normalizeProviderConfig,
  validateProviderEndpoint,
} from "./runtime-config.js";
import {
  escapeHtml,
  sanitizeApiResult,
  sanitizeSnapshot,
  trustedApiResponse,
} from "./worker-output.js";

(function initializeAgentZeroWorkerRuntime() {
  "use strict";

  const worker = new Worker("/wasm/worker.js", { type: "module" });
  const providerWorker = new Worker("/wasm/provider-worker.js", { type: "module" });
  const sendToWorker = worker.postMessage.bind(worker);
  const sendToProvider = providerWorker.postMessage.bind(providerWorker);
  const runtimeChannel = new MessageChannel();
  const runtimeRelayPort = runtimeChannel.port1;
  const sendToRuntime = runtimeRelayPort.postMessage.bind(runtimeRelayPort);
  const providerChannel = new MessageChannel();
  const providerRelayPort = providerChannel.port1;
  const sendProviderResponse = providerRelayPort.postMessage.bind(providerRelayPort);
  const pending = new Map();
  const providerPending = new Map();
  const socketClients = new Map();
  const allSocketClients = new Set();
  const statusListeners = new Set();
  let requestId = 0;
  let providerRequestId = 0;
  let workerReadyResolve;
  let workerReadyReject;
  let providerReadyResolve;
  let providerReadyReject;
  let configurationQueue = Promise.resolve();
  let status = { message: "Starting WebAssembly runtime…", state: "loading" };
  let workerEpoch = globalThis.runtimeInfo?.id || "wasm";

  const workerReady = new Promise((resolve, reject) => {
    workerReadyResolve = resolve;
    workerReadyReject = reject;
  });
  const providerReady = new Promise((resolve, reject) => {
    providerReadyResolve = resolve;
    providerReadyReject = reject;
  });

  function storedConfig() {
    try {
      const storedEndpoint =
        localStorage.getItem("a0-wasm-endpoint") || DEFAULT_RUNTIME_CONFIG.endpoint;
      let endpoint = DEFAULT_RUNTIME_CONFIG.endpoint;
      try {
        endpoint = validateProviderEndpoint(storedEndpoint);
      } catch (_error) {
        localStorage.removeItem("a0-wasm-endpoint");
      }
      return {
        endpoint,
        model: localStorage.getItem("a0-wasm-model") || DEFAULT_RUNTIME_CONFIG.model,
        maxTurns: DEFAULT_RUNTIME_CONFIG.maxTurns,
      };
    } catch (_error) {
      return { ...DEFAULT_RUNTIME_CONFIG };
    }
  }

  let config = storedConfig();

  function setStatus(message, state = "loading") {
    status = { message: String(message || ""), state };
    for (const listener of statusListeners) listener({ ...status });
    globalThis.dispatchEvent(
      new CustomEvent("wasm-runtime-status", { detail: { ...status } }),
    );
  }

  function callWorker(type, payload = {}, transfer = [], options = {}) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      let timeoutId;
      let abortListener;
      const cleanup = () => {
        pending.delete(id);
        if (timeoutId) clearTimeout(timeoutId);
        if (abortListener && options.signal) {
          options.signal.removeEventListener("abort", abortListener);
        }
      };
      const settle = (callback) => (value) => {
        cleanup();
        callback(value);
      };
      pending.set(id, {
        resolve: settle(resolve),
        reject: settle(reject),
      });

      const timeoutMs = Number(options.timeoutMs || 0);
      if (timeoutMs > 0) {
        timeoutId = setTimeout(
          () => pending.get(id)?.reject(new Error("Request timeout")),
          timeoutMs,
        );
      }
      if (options.signal) {
        abortListener = () => {
          pending
            .get(id)
            ?.reject(new DOMException("The operation was aborted", "AbortError"));
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }
      sendToRuntime({ id, type, ...payload }, transfer);
    });
  }

  function callProvider(type, payload = {}) {
    const id = ++providerRequestId;
    return new Promise((resolve, reject) => {
      providerPending.set(id, { resolve, reject });
      sendToProvider({ id, type, ...payload });
    });
  }

  function enqueueConfiguration(operation) {
    const queued = configurationQueue.then(operation, operation);
    configurationQueue = queued.catch(() => {});
    return queued;
  }

  providerRelayPort.addEventListener("message", ({ data }) => {
    if (data?.type !== "provider_request") return;
    callProvider("request", { payload: data.payload }).then(
      (result) => sendProviderResponse({
        type: "provider_response",
        provider_request_id: data.provider_request_id,
        result,
      }),
      (error) => sendProviderResponse({
        type: "provider_response",
        provider_request_id: data.provider_request_id,
        error: error instanceof Error ? error.message : "Provider request failed",
      }),
    );
  });
  providerRelayPort.start();

  const initialized = Promise.all([workerReady, providerReady]).then(async () => {
    await callProvider("configure", { config: { ...config, apiKey: "" } });
    await callWorker("configure", { config });
    setStatus(
      config.endpoint === DEFAULT_RUNTIME_CONFIG.endpoint
        ? "WebAssembly · offline demo"
        : "WebAssembly · provider ready",
      "ready",
    );
  });

  function normalizeHeaders(headers) {
    return Object.fromEntries(new Headers(headers || {}).entries());
  }

  async function serializeBody(body) {
    if (body == null) return { body: null, bodyType: "none", transfer: [] };
    if (body instanceof FormData) {
      const records = [];
      const transfer = [];
      for (const [name, value] of body.entries()) {
        if (typeof value === "string") {
          records.push({ name, kind: "text", value });
          continue;
        }
        const data = await value.arrayBuffer();
        records.push({
          name,
          kind: "file",
          filename: value.name,
          mimeType: value.type,
          data,
        });
        transfer.push(data);
      }
      return { body: records, bodyType: "form-data", transfer };
    }
    if (body instanceof Blob) {
      const data = await body.arrayBuffer();
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    if (body instanceof ArrayBuffer) {
      const data = body.slice(0);
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    if (ArrayBuffer.isView(body)) {
      const data = body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength,
      );
      return { body: data, bodyType: "binary", transfer: [data] };
    }
    return { body: String(body), bodyType: "text", transfer: [] };
  }

  function decodeBase64(value) {
    const binary = atob(String(value || ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function responseBody(result) {
    if (result?.bodyType === "base64") return decodeBase64(result.body);
    if (result?.bodyType === "binary") return result.body || new Uint8Array();
    if (result?.bodyType === "json" && typeof result.body !== "string") {
      return JSON.stringify(result.body ?? null);
    }
    return result?.body ?? "";
  }

  function normalizeStateRequest(value) {
    const source = value && typeof value === "object" ? value : {};
    const offset = (candidate) => {
      const number = Number(candidate);
      return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
    };
    return {
      context: typeof source.context === "string" ? source.context : null,
      log_from: offset(source.log_from),
      notifications_from: offset(source.notifications_from),
      timezone: typeof source.timezone === "string"
        ? source.timezone.slice(0, 128)
        : "UTC",
    };
  }

  class LocalWebSocketClient {
    constructor(namespace) {
      this.namespace = namespace || "/";
      this.connected = false;
      this.sequence = 1;
      this.handlers = new Set();
      this.subscriptions = new Map();
      this.connectCallbacks = new Set();
      this.disconnectCallbacks = new Set();
      this.errorCallbacks = new Set();
      this.hasConnectedOnce = false;
      this.handshakeGeneration = 0;
      this.handshakePending = false;
      this.bufferedStatePushes = [];
      allSocketClients.add(this);
    }

    addHandlers(handlers) {
      for (const handler of handlers || []) this.handlers.add(handler);
    }

    async connect() {
      await initialized;
      if (this.connected) return;
      this.connected = true;
      const info = {
        runtimeId: globalThis.runtimeInfo?.id || "wasm",
        runtimeChanged: false,
        firstConnect: !this.hasConnectedOnce,
      };
      this.hasConnectedOnce = true;
      queueMicrotask(() => {
        for (const callback of this.connectCallbacks) {
          try {
            callback(info);
          } catch (error) {
            this.reportError(error);
          }
        }
      });
    }

    async disconnect() {
      if (!this.connected) return;
      this.connected = false;
      for (const callback of this.disconnectCallbacks) {
        try {
          callback("client disconnect");
        } catch (error) {
          this.reportError(error);
        }
      }
    }

    isConnected() {
      return this.connected;
    }

    async emit(eventType, data) {
      await this.connect();
      await callWorker("state", { action: "emit", eventType, payload: data || {} });
    }

    async request(eventType, data, options = {}) {
      await this.connect();
      const timeoutMs = Number(options.timeoutMs || 0);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        throw new Error("timeoutMs must be a non-negative number");
      }
      return await this.requestWithoutTimeout(eventType, data, { timeoutMs });
    }

    async requestWithoutTimeout(eventType, data, options = {}) {
      if (eventType !== "state_request") {
        return await callWorker("state", {
          action: "request",
          eventType,
          payload: data || {},
        }, [], options);
      }

      this.sequence = 1;
      const generation = ++this.handshakeGeneration;
      this.handshakePending = true;
      this.bufferedStatePushes = [];
      let stateResult;
      try {
        stateResult = await callWorker("state", {
          action: "snapshot",
          payload: normalizeStateRequest(data),
        }, [], options);
      } catch (error) {
        if (generation === this.handshakeGeneration) {
          const buffered = this.bufferedStatePushes;
          this.bufferedStatePushes = [];
          this.handshakePending = false;
          for (const push of buffered) this.deliverNow("state_push", push);
        }
        throw error;
      }
      const snapshot = sanitizeSnapshot(stateResult?.snapshot || stateResult);
      const pushBoundary = Number.isFinite(Number(stateResult?.push_sequence))
        ? Number(stateResult.push_sequence)
        : null;
      setTimeout(() => {
        if (generation !== this.handshakeGeneration) return;
        this.deliverNow("state_push", {
          runtime_epoch: workerEpoch,
          snapshot,
        });
        const buffered = this.bufferedStatePushes;
        this.bufferedStatePushes = [];
        this.handshakePending = false;
        for (const push of buffered) {
          const workerSequence = Number(push?.seq);
          if (
            pushBoundary !== null &&
            Number.isFinite(workerSequence) &&
            workerSequence <= pushBoundary
          ) {
            continue;
          }
          this.deliverNow("state_push", push);
        }
      });
      return {
        correlationId: null,
        results: [
          {
            ok: true,
            data: {
              runtime_epoch: workerEpoch,
              seq_base: 1,
            },
          },
        ],
      };
    }

    async on(eventType, callback) {
      await this.connect();
      if (!this.subscriptions.has(eventType)) {
        this.subscriptions.set(eventType, new Set());
      }
      this.subscriptions.get(eventType).add(callback);
    }

    off(eventType, callback) {
      const callbacks = this.subscriptions.get(eventType);
      if (!callbacks) return;
      if (callback) callbacks.delete(callback);
      else callbacks.clear();
      if (!callbacks.size) this.subscriptions.delete(eventType);
    }

    onConnect(callback) {
      if (typeof callback === "function") this.connectCallbacks.add(callback);
    }

    onDisconnect(callback) {
      if (typeof callback === "function") this.disconnectCallbacks.add(callback);
    }

    onError(callback) {
      if (typeof callback === "function") this.errorCallbacks.add(callback);
    }

    deliver(eventType, data) {
      if (!this.connected) return;
      if (eventType === "state_push" && this.handshakePending) {
        this.bufferedStatePushes.push(data);
        return;
      }
      this.deliverNow(eventType, data);
    }

    deliverNow(eventType, data) {
      if (!this.connected) return;
      const envelope = {
        handlerId: "wasm-runtime",
        eventId: `wasm-${Date.now()}-${this.sequence + 1}`,
        correlationId: null,
        ts: new Date().toISOString(),
        data: {
          ...data,
          ...(eventType === "state_push"
            ? {
                runtime_epoch: workerEpoch,
                seq: ++this.sequence,
              }
            : {}),
        },
      };
      for (const callback of this.subscriptions.get(eventType) || []) {
        try {
          callback(envelope);
        } catch (error) {
          this.reportError(error);
        }
      }
      for (const callback of this.subscriptions.get("*") || []) {
        try {
          callback(eventType, envelope);
        } catch (error) {
          this.reportError(error);
        }
      }
    }

    reportError(error) {
      for (const callback of this.errorCallbacks) callback(error);
    }
  }

  function normalizeNamespace(namespace) {
    const value = String(namespace || "/").trim();
    return value.startsWith("/") ? value : `/${value}`;
  }

  function getNamespacedClient(namespace) {
    const key = normalizeNamespace(namespace);
    if (!socketClients.has(key)) {
      socketClients.set(key, new LocalWebSocketClient(key));
    }
    return socketClients.get(key);
  }

  const runtime = {
    ready: initialized,

    async fetchApi(url, request = {}) {
      await initialized;
      await configurationQueue;
      if (request.signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      const target = new URL(url, globalThis.location.origin);
      const endpoint = target.pathname
        .replace(/^\/+/, "")
        .replace(/^api\//, "")
        .replace(/\/$/, "");
      const localResult = trustedApiResponse(endpoint, { body: request.body });
      if (localResult) {
        return new Response(responseBody(localResult), {
          status: localResult.status,
          headers: localResult.headers,
        });
      }
      const serialized = await serializeBody(request.body);
      const workerRequest = callWorker(
        "api",
        {
          path: `${target.pathname}${target.search}`,
          method: String(request.method || "GET").toUpperCase(),
          headers: normalizeHeaders(request.headers),
          body: serialized.body,
          bodyType: serialized.bodyType,
        },
        serialized.transfer,
        { signal: request.signal },
      );
      const result = sanitizeApiResult(endpoint, await workerRequest);
      const statusCode = Number(result?.status || 200);
      const noBody = [204, 205, 304].includes(statusCode);
      return new Response(noBody ? null : responseBody(result), {
        status: statusCode,
        headers: result?.headers || {},
      });
    },

    createNamespacedClient(namespace) {
      return new LocalWebSocketClient(normalizeNamespace(namespace));
    },

    getNamespacedClient,

    getConfig() {
      return { ...config };
    },

    getStatus() {
      return { ...status };
    },

    subscribeStatus(listener) {
      if (typeof listener !== "function") return () => {};
      statusListeners.add(listener);
      listener({ ...status });
      return () => statusListeners.delete(listener);
    },

    configure(nextConfig = {}) {
      return enqueueConfiguration(async () => {
        await Promise.all([workerReady, providerReady]);
        const privateConfig = normalizeProviderConfig(nextConfig);
        const { apiKey, ...candidateConfig } = privateConfig;
        const { endpoint, model } = candidateConfig;
        setStatus("Configuring WebAssembly runtime…");
        try {
          // This worker call is queued behind any active agent turn. API calls
          // wait on configurationQueue, so no turn can observe split config.
          await callWorker("configure", { config: candidateConfig });
          await callProvider("configure", {
            config: privateConfig,
          });
        } catch (error) {
          setStatus(
            error instanceof Error ? error.message : "Runtime configuration failed",
            "error",
          );
          throw error;
        }
        config = candidateConfig;
        try {
          localStorage.setItem("a0-wasm-endpoint", endpoint);
          localStorage.setItem("a0-wasm-model", model);
        } catch (_error) {
          // Storage can be unavailable; this tab remains configured.
        }
        setStatus(
          endpoint === DEFAULT_RUNTIME_CONFIG.endpoint
            ? "WebAssembly · offline demo"
            : "WebAssembly · provider ready",
          "ready",
        );
        document.dispatchEvent(new CustomEvent("model-setup-changed"));
        return { ...config };
      });
    },
  };

  globalThis.agentZeroRuntime = runtime;

  providerWorker.addEventListener("message", ({ data }) => {
    if (data.type === "ready") {
      providerReadyResolve();
      return;
    }
    if (data.type !== "result") return;
    const request = providerPending.get(data.id);
    if (!request) return;
    providerPending.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.result);
  });

  providerWorker.addEventListener("error", () => {
    const error = new Error("Provider worker failed to start");
    providerReadyReject(error);
    for (const request of providerPending.values()) request.reject(error);
    providerPending.clear();
  });

  runtimeRelayPort.addEventListener("message", ({ data }) => {
    if (data.type === "status") {
      setStatus(escapeHtml(data.message, 10_000), data.state || "loading");
      return;
    }
    if (data.type === "progress") {
      setStatus(escapeHtml(data.message, 10_000), data.active ? "loading" : "ready");
      return;
    }
    if (data.type === "fatal") {
      const error = new Error(
        escapeHtml(data.message || "WebAssembly runtime failed", 10_000),
      );
      setStatus(error.message, "error");
      workerReadyReject(error);
      for (const client of allSocketClients) client.reportError(error);
      for (const request of pending.values()) request.reject(error);
      pending.clear();
      return;
    }
    if (data.type === "ready") {
      if (typeof data.runtime_epoch === "string" && data.runtime_epoch) {
        workerEpoch = data.runtime_epoch;
      }
      workerReadyResolve();
      return;
    }
    if (data.type === "push") {
      const pushData = data.data && typeof data.data === "object" ? data.data : {};
      const safePushData = {
        ...pushData,
        snapshot: sanitizeSnapshot(pushData.snapshot),
      };
      for (const client of allSocketClients) {
        client.deliver(data.event, safePushData);
      }
      return;
    }
    if (data.type !== "result") return;
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(escapeHtml(data.error, 10_000)));
    else request.resolve(data.result);
  });
  runtimeRelayPort.start();

  sendToWorker({ type: "connect_runtime" }, [runtimeChannel.port2]);
  sendToWorker({ type: "connect_provider" }, [providerChannel.port2]);

  worker.addEventListener("error", () => {
    const error = new Error("WebAssembly runtime worker failed to start");
    setStatus(error.message, "error");
    workerReadyReject(error);
    for (const client of allSocketClients) client.reportError(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
})();
