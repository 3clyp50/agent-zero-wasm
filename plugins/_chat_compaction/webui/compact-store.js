import { createStore } from "/js/AlpineStore.js";
import { callJsonApi } from "/js/api.js";
import {
  closeModal as closeSharedModal,
  isModalOpen,
  openModal as openSharedModal,
} from "/js/modals.js";
import {
  toastFrontendSuccess,
  toastFrontendError,
} from "/components/notifications/notification-store.js";
import { store as modelConfigStore } from "/plugins/_model_config/webui/model-config-store.js";
import {
  createCompactionRuntime,
  inspectHistory,
} from "/plugins/_chat_compaction/wasm/runtime.js";
import { getChatCompactionBinding } from "/plugins/_chat_compaction/wasm/browser-api.js";

const browserRuntime = () => globalThis.runtimeInfo?.target === "wasm";
const MODAL_PATH = "/plugins/_chat_compaction/webui/compact-modal.html";
const phaseLabels = Object.freeze({
  backup: "Creating verified UTF-8 backup…",
  summarizing: "Generating bounded summary…",
  prepared: "Validating replacement…",
  "history-written": "Committing compacted history…",
  committed: "Finalizing transaction…",
});
const recoveryLabels = Object.freeze({
  resumed: "Recovered an interrupted transaction and committed its validated replacement.",
  finalized: "Verified a previously committed replacement and cleared its journal.",
  restored: "Restored the original history after detecting an incomplete write.",
  "discarded-stale": "Cleared an early stale journal without changing the current chat.",
  "discarded-conflict": "Found newer chat history and preserved it instead of replaying a stale journal.",
  "discarded-corrupt": "Discarded an invalid journal without changing the current chat.",
  "discarded-rolled-back": "Verified that rollback had restored the original chat and cleared the stale commit journal.",
});

export const store = createStore("compactStore", {
  compacting: false,
  stats: null,
  presets: [],
  selectedPresetName: "",
  useChatModel: true,
  phase: "idle",
  statusText: "",
  unavailableReason: "",
  recoveryNotice: "",
  lastResult: null,
  abortController: null,
  minTokens: 1000,

  get canCompact() {
    const compactableCount = this.stats?.compactable_count ?? this.stats?.message_count ?? 0;
    const tokenCount = this.stats?.token_count ?? 0;
    return Boolean(
      compactableCount >= 2
      && tokenCount >= this.minTokens
      && !this.unavailableReason
      && !this.compacting
    );
  },

  get selectedModelDisplay() {
    if (this.selectedPresetName) {
      const preset = this.presets.find((item) => item.name === this.selectedPresetName);
      const config = this.useChatModel ? preset?.chat : preset?.utility;
      if (config?.name) return config.name;
    }
    return this.useChatModel
      ? this.stats?.chat_model_name || "Current chat model"
      : this.stats?.utility_model_name || "Current utility model";
  },

  _browserContext() {
    const binding = getChatCompactionBinding();
    if (!binding) throw new Error("Chat history integration is not connected to the WebAssembly runtime yet.");
    const contextId = String(binding.getContextId() || "").trim();
    if (!contextId) throw new Error("Start or select a chat before compacting its history.");
    return { binding, contextId };
  },

  _browserTransaction(binding, contextId, hooks = {}) {
    return createCompactionRuntime({
      storage: globalThis.localStorage,
      historyAdapter: {
        read: () => binding.readHistory(contextId),
        write: (_ignored, history) => binding.writeHistory(contextId, history),
      },
      summarizer: ({ history, signal }) => binding.summarize({
        contextId,
        history,
        signal,
        presetName: this.selectedPresetName || null,
        useChatModel: this.useChatModel,
      }),
      hooks,
    });
  },

  async _fetchBrowserStats() {
    this.unavailableReason = "";
    this.recoveryNotice = "";
    this.lastResult = null;
    try {
      const { binding, contextId } = this._browserContext();
      const transaction = this._browserTransaction(binding, contextId);
      const recovery = await binding.runExclusive(
        contextId,
        () => transaction.recover(contextId),
      );
      if (recovery.action !== "none") {
        this.recoveryNotice = recoveryLabels[recovery.action] || "Recovered an interrupted compaction transaction.";
      }
      const normalized = inspectHistory(await binding.readHistory(contextId));
      const chars = normalized.history.reduce((total, message) => total + message.content.length, 0);
      this.stats = {
        message_count: normalized.history.length,
        compactable_count: normalized.history.length - normalized.spanStart,
        token_count: Math.max(1, Math.ceil(chars / 4)),
        chat_model_name: "Current browser chat model",
        utility_model_name: "Current browser utility model",
      };
      await modelConfigStore.ensureLoaded();
      await modelConfigStore.loadGlobalPresets();
      this.presets = modelConfigStore.globalPresets || [];
    } catch (error) {
      this.stats = null;
      this.unavailableReason = error instanceof Error ? error.message : "Chat compaction is unavailable.";
    }
  },

  async fetchStats() {
    if (this.compacting) return;
    if (!isModalOpen(MODAL_PATH)) {
      this.stats = null;
      this.presets = [];
      this.selectedPresetName = "";
      this.useChatModel = true;
      this.phase = "idle";
      this.statusText = "";
      this.unavailableReason = "";
      this.recoveryNotice = "";
      this.lastResult = null;
      const closed = openSharedModal(MODAL_PATH, () => !this.compacting);
      Promise.resolve(closed).then(
        () => this._resetAfterClose(),
        () => this._resetAfterClose(),
      );
    }
    if (browserRuntime()) return this._fetchBrowserStats();
    try {
      const contextId = globalThis.getContext?.();
      if (!contextId) throw new Error("No active chat");
      const [statsResult] = await Promise.all([
        callJsonApi("/plugins/_chat_compaction/compact_chat", { context: contextId, action: "stats" }),
        modelConfigStore.ensureLoaded(),
        modelConfigStore.loadGlobalPresets(),
      ]);
      if (!statsResult?.ok) throw new Error(statsResult?.message || "Failed to fetch stats");
      this.stats = statsResult.stats;
      this.presets = modelConfigStore.globalPresets || [];
    } catch (error) {
      this.stats = null;
      this.unavailableReason = error instanceof Error ? error.message : "Chat compaction is unavailable.";
    }
  },

  async _compactBrowser() {
    if (this.compacting) return;
    this.compacting = true;
    this.phase = "backup";
    this.statusText = phaseLabels.backup;
    this.lastResult = null;
    this.abortController = new AbortController();
    try {
      const { binding, contextId } = this._browserContext();
      const transaction = this._browserTransaction(binding, contextId, {
        onPhase: async (phase) => {
          this.phase = phase;
          this.statusText = phaseLabels[phase] || "Compacting chat history…";
        },
      });
      const result = await binding.runExclusive(
        contextId,
        () => transaction.compact(contextId, { signal: this.abortController.signal }),
        { signal: this.abortController.signal },
      );
      this.phase = "success";
      this.statusText = "Compaction committed. The verified backup journal was removed.";
      this.lastResult = { type: "success", sourceCount: result.sourceCount, resultCount: result.resultCount };
      const resultChars = result.history.reduce((total, message) => total + message.content.length, 0);
      this.stats = {
        ...this.stats,
        message_count: result.resultCount,
        compactable_count: 1,
        token_count: Math.max(1, Math.ceil(resultChars / 4)),
      };
      toastFrontendSuccess("Chat history compacted", "Compaction");
    } catch (error) {
      const aborted = error?.name === "AbortError";
      const conflict = error?.name === "CompactionConflictError";
      this.phase = conflict ? "conflict" : "rollback";
      this.statusText = conflict
        ? "Chat changed during summarization. Newer messages were preserved and no replacement was written."
        : aborted
          ? "Compaction cancelled. Original history restored."
          : "Compaction failed. Original history restored from the verified backup.";
      this.lastResult = {
        type: conflict ? "conflict" : "rollback",
        message: error instanceof Error ? error.message : "Compaction failed",
      };
      toastFrontendError(this.lastResult.message, conflict ? "Compaction skipped" : aborted ? "Compaction cancelled" : "Compaction rolled back");
    } finally {
      this.compacting = false;
      this.abortController = null;
    }
  },

  async compact() {
    if (this.compacting) return;
    if (!this.canCompact) {
      toastFrontendError("Chat needs at least two conversation messages and 1,000 estimated tokens.", "Compaction");
      return;
    }
    if (browserRuntime()) return this._compactBrowser();
    this.compacting = true;
    let succeeded = false;
    try {
      const contextId = globalThis.getContext?.();
      if (!contextId) throw new Error("No active chat");
      const result = await callJsonApi("/plugins/_chat_compaction/compact_chat", {
        context: contextId,
        action: "compact",
        use_chat_model: this.useChatModel,
        preset_name: this.selectedPresetName || null,
      });
      if (!result?.ok) throw new Error(result?.message || "Compaction failed");
      toastFrontendSuccess("Compaction started", "Compaction");
      succeeded = true;
    } catch (error) {
      toastFrontendError(error.message, "Compaction");
    } finally {
      this.compacting = false;
    }
    if (succeeded) await this.closeModal();
  },

  cancelCompaction() {
    this.abortController?.abort();
  },

  _resetAfterClose() {
    if (this.compacting) return;
    this.stats = null;
    this.presets = [];
    this.selectedPresetName = "";
    this.useChatModel = true;
    this.phase = "idle";
    this.statusText = "";
    this.unavailableReason = "";
    this.recoveryNotice = "";
    this.lastResult = null;
  },

  async closeModal() {
    if (this.compacting) return;
    await closeSharedModal(MODAL_PATH);
  },
});
