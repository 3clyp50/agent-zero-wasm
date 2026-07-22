import { createStore } from "/js/AlpineStore.js";
import { callJsonApi } from "/js/api.js";
import { sttService } from "/js/stt-service.js";
import { ttsService } from "/js/tts-service.js";
import { sendMessage, updateChatInput } from "/index.js";
import { createComposerDelivery } from "/plugins/_whisper_stt/wasm/composer-delivery.js";
import { createSpeechRuntime, normalizeSpeechLanguage } from "/plugins/_whisper_stt/wasm/runtime.js";
import { reconcileSpeechProvider } from "/plugins/_whisper_stt/wasm/provider-lifecycle.js";

const PLUGIN_NAME = "_whisper_stt";
const DEFAULT_CONFIG = Object.freeze({
  language: "en-US",
  continuous: false,
  interim_results: true,
  message_mode: "draft",
});

const MIC_CLASSES = [
  "mic-disabled", "mic-unavailable", "mic-idle", "mic-starting",
  "mic-listening", "mic-stopping", "mic-denied", "mic-error",
];

const MIC_LABELS = Object.freeze({
  disabled: "Browser speech input disabled",
  unavailable: "Speech Recognition unavailable in this browser",
  idle: "Start browser speech input",
  starting: "Requesting browser microphone access",
  listening: "Stop and deliver browser speech input",
  stopping: "Finishing browser speech input",
  denied: "Microphone permission denied; activate to retry",
  error: "Speech Recognition error; activate to retry",
});

function normalizeConfig(value = {}) {
  const language = normalizeSpeechLanguage(value.language ?? DEFAULT_CONFIG.language);
  return {
    language: language || "auto",
    continuous: value.continuous === true,
    interim_results: value.interim_results !== false,
    message_mode: value.message_mode === "send" ? "send" : "draft",
  };
}

function clearTooltip(element) {
  globalThis.bootstrap?.Tooltip?.getInstance?.(element)?.dispose?.();
  for (const name of ["title", "data-bs-original-title", "data-bs-toggle", "data-bs-trigger", "data-bs-tooltip-initialized"]) {
    element.removeAttribute(name);
  }
}

const model = {
  runtimeInitialized: false,
  loading: false,
  enabled: true,
  config: { ...DEFAULT_CONFIG },
  configSource: "Browser defaults",
  runtime: null,
  providerCleanup: null,
  runtimeSnapshot: {
    supported: false,
    state: "unavailable",
    reason: "Checking browser Speech Recognition support.",
    active: false,
    preview: "",
  },
  _ttsListener: null,
  _pageHideListener: null,
  _pageShowListener: null,
  _visibilityListener: null,
  _navigationListener: null,

  async initRuntime() {
    if (this.runtimeInitialized) return;
    this.runtimeInitialized = true;
    await this.refreshConfig();

    const delivery = createComposerDelivery({ updateChatInput, sendMessage });
    const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
    this.runtime = createSpeechRuntime({
      Recognition,
      insertDraft: (text) => delivery.insertDraft(text),
      sendMessage: (text) => delivery.sendLiteral(text),
      onChange: (next) => {
        this.runtimeSnapshot = { ...next };
        this.notifyStatusChange();
      },
    });
    this.runtimeSnapshot = { ...this.runtime.snapshot() };
    this.syncProviderRegistration();
    this.bindLifecycle();
    this.notifyStatusChange();
  },

  async refreshConfig() {
    this.loading = true;
    try {
      const listing = await callJsonApi("plugins_list", {
        filter: { builtin: true, custom: false, search: PLUGIN_NAME },
      });
      const plugin = (listing?.plugins || []).find((item) => item?.name === PLUGIN_NAME);
      if (!plugin) {
        this.config = { ...DEFAULT_CONFIG };
        this.enabled = true;
        this.configSource = "Browser defaults · registry integration pending";
        return;
      }
      this.enabled = plugin.toggle_state !== "disabled";
      const result = await callJsonApi("plugins", {
        action: "get_config",
        plugin_name: PLUGIN_NAME,
        project_name: "",
        agent_profile: "",
      });
      this.config = normalizeConfig(result?.data || DEFAULT_CONFIG);
      this.configSource = "Browser plugin configuration";
    } catch (_error) {
      this.config = { ...DEFAULT_CONFIG };
      this.enabled = true;
      this.configSource = "Browser defaults · configuration unavailable";
    } finally {
      this.loading = false;
      if (this.runtime) this.syncProviderRegistration();
      this.updateMicrophoneButtonUI();
    }
  },

  bindLifecycle() {
    if (!this._ttsListener) {
      this._ttsListener = (event) => {
        if (event?.detail?.isSpeaking) this.cancelListening();
      };
      ttsService.addEventListener("statechange", this._ttsListener);
    }
    if (!this._pageHideListener) {
      this._pageHideListener = () => this.disposeRuntime();
      globalThis.addEventListener("pagehide", this._pageHideListener);
    }
    if (!this._pageShowListener) {
      this._pageShowListener = (event) => {
        if (event?.persisted && !this.runtimeInitialized) void this.initRuntime();
      };
      globalThis.addEventListener("pageshow", this._pageShowListener);
    }
    if (!this._navigationListener) {
      this._navigationListener = () => this.cancelListening();
      globalThis.addEventListener("popstate", this._navigationListener);
    }
    if (!this._visibilityListener) {
      this._visibilityListener = () => {
        if (document.visibilityState === "hidden") this.cancelListening();
      };
      document.addEventListener("visibilitychange", this._visibilityListener);
    }
  },

  registerProvider() {
    if (this.providerCleanup || !this.enabled || !this.supported) return;
    this.providerCleanup = sttService.registerProvider(PLUGIN_NAME, {
      handleMicrophoneClick: () => this.handleMicrophoneClick(),
      requestMicrophonePermission: () => this.startListening(),
      updateMicrophoneButtonUI: () => this.updateMicrophoneButtonUI(),
      stop: () => this.cancelListening(),
      getStatus: () => this.micStatus,
    });
  },

  syncProviderRegistration() {
    return reconcileSpeechProvider({
      enabled: this.enabled,
      supported: this.supported,
      runtimeReady: Boolean(this.runtime),
      registered: Boolean(this.providerCleanup),
      register: () => this.registerProvider(),
      cancel: () => this.cancelListening(),
      unregister: () => this.unregisterProvider(),
    });
  },

  unregisterProvider() {
    if (!this.providerCleanup) return;
    this.providerCleanup();
    this.providerCleanup = null;
  },

  async handleMicrophoneClick() {
    await this.initRuntime();
    if (!this.enabled || !this.supported) {
      this.notifyStatusChange();
      return false;
    }
    if (["starting", "listening"].includes(this.micStatus)) return this.stopListening();
    if (this.micStatus === "stopping") return false;
    return this.startListening();
  },

  startListening() {
    if (!this.runtime || !this.enabled) return false;
    ttsService.stop();
    const result = this.runtime.start(this.config);
    this.runtimeSnapshot = { ...this.runtime.snapshot() };
    this.notifyStatusChange();
    return result.ok;
  },

  stopListening() {
    const stopped = this.runtime?.stop?.() || false;
    this.runtimeSnapshot = { ...this.runtime.snapshot() };
    this.notifyStatusChange();
    return stopped;
  },

  cancelListening() {
    const cancelled = this.runtime?.cancel?.() || false;
    if (this.runtime) this.runtimeSnapshot = { ...this.runtime.snapshot() };
    this.notifyStatusChange();
    return cancelled;
  },

  onModalOpened() {
    return this.initRuntime();
  },

  onModalClosed() {
    this.cancelListening();
  },

  disposeRuntime() {
    this.runtime?.dispose?.();
    this.runtime = null;
    this.runtimeInitialized = false;
    this.runtimeSnapshot = {
      supported: false,
      state: "unavailable",
      reason: "Browser Speech Recognition lifecycle is not initialized.",
      active: false,
      preview: "",
    };
    this.unregisterProvider();
  },

  notifyStatusChange() {
    this.updateMicrophoneButtonUI();
    sttService.emitStatusChange(this.micStatus);
  },

  updateMicrophoneButtonUI() {
    const button = document.getElementById("microphone-button");
    if (!button) return;
    const status = this.enabled ? this.micStatus : "disabled";
    clearTooltip(button);
    button.classList.remove(...MIC_CLASSES);
    button.classList.add(`mic-${status}`);
    button.disabled = status === "disabled" || status === "unavailable";
    button.setAttribute("data-status", status);
    button.setAttribute("aria-label", MIC_LABELS[status] || "Browser speech input");
    button.setAttribute("aria-pressed", String(["starting", "listening", "stopping"].includes(status)));
  },

  async openConfig() {
    const { store } = await import("/components/plugins/plugin-settings-store.js");
    await store.openConfig(PLUGIN_NAME);
  },

  openPanel() {
    return globalThis.openModal?.(`/plugins/${PLUGIN_NAME}/webui/main.html`);
  },

  get supported() {
    return this.runtimeSnapshot.supported === true;
  },

  get micStatus() {
    return this.runtimeSnapshot.state || "unavailable";
  },

  get statusText() {
    return {
      unavailable: "Unavailable",
      idle: "Ready",
      starting: "Starting",
      listening: "Listening",
      stopping: "Finishing",
      denied: "Permission denied",
      error: "Error",
    }[this.micStatus] || "Unavailable";
  },

  get statusClass() {
    if (this.micStatus === "idle") return "ok";
    if (["starting", "listening", "stopping"].includes(this.micStatus)) return "active";
    return "warn";
  },

  get languageLabel() {
    return this.config.language === "auto" || !this.config.language
      ? "Browser default"
      : normalizeSpeechLanguage(this.config.language) || "Browser default";
  },

  get messageModeLabel() {
    return this.config.message_mode === "send" ? "Send immediately" : "Insert in composer";
  },

  get canStart() {
    return this.enabled && this.supported && !["starting", "listening", "stopping"].includes(this.micStatus);
  },

  get canStop() {
    return ["starting", "listening"].includes(this.micStatus);
  },
};

export const store = createStore("whisperStt", model);
