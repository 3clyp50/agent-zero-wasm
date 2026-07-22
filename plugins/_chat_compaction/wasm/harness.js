import { createCompactionRuntime, inspectHistory } from "./runtime.js";

const params = new URLSearchParams(location.search);
const requestedState = params.get("state") || "before";
document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";

const contextId = "chat-compaction-evidence";
const journalPrefix = "agent-zero-wasm:evidence:chat-compaction:";
const journalKey = `${journalPrefix}${contextId}`;
const sourceHistory = () => [
  { role: "system", content: "Preserve safety, source provenance, and the user's active objective." },
  { role: "user", content: `Audit the WebAssembly architecture and keep the implementation decisions. ${"The browser runtime must remain deterministic, recoverable, modular, and useful offline. ".repeat(72)}` },
  { role: "assistant", content: "I mapped the browser runtime, model configuration, memory, skills, and chat persistence boundaries." },
  { role: "user", content: "Record the remaining parity gaps and the next verification steps." },
  { role: "assistant", content: "The next pass should verify plugin registration, provider presets, composer actions, and reload recovery." },
];
const safeSummary = "Architecture summary: the browser runtime is Docker-free, preserves plugin boundaries, and now has a checksummed chat-compaction transaction. Next verify shared registry exposure, provider preset execution, and prompt-cache reset after commit.";

let history = sourceHistory();
let activeController = null;
let phase = "idle";
let state = "before";
let previouslyFocused = null;

const $ = (id) => document.getElementById(id);
const layer = $("modal-layer");
const dialog = $("dialog");
const focusableSelector = "button:not([disabled]):not([hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

function storage() {
  return globalThis.localStorage;
}

const adapter = {
  async read() { return structuredClone(history); },
  async write(_contextId, next) { history = structuredClone(next); },
};

function setPhase(next) {
  phase = next;
  const labels = {
    backup: "Creating verified UTF-8 backup…",
    summarizing: "Generating a bounded summary…",
    prepared: "Validating the replacement checksum…",
    "history-written": "Committing compacted history…",
    committed: "Finalizing the transaction…",
  };
  showTransaction("progress", "Compaction in progress", labels[next] || "Compacting chat history…");
  $("progress").hidden = false;
  const order = ["backup", "summarizing", "prepared", "history-written", "committed"];
  const current = order.indexOf(next);
  document.querySelectorAll("[data-phase]").forEach((node) => {
    node.classList.toggle("active", order.indexOf(node.dataset.phase) <= current);
  });
}

function wait(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      const error = new Error("Chat compaction was aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });
}

function runtime({ fail = false, hold = false, conflict = false, onPrepared = null } = {}) {
  return createCompactionRuntime({
    storage: storage(),
    keyPrefix: journalPrefix,
    historyAdapter: adapter,
    summarizer: async ({ signal }) => {
      if (hold) {
        document.body.dataset.ready = "true";
        await new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const error = new Error("Chat compaction was aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
      await wait(180, signal);
      if (fail) throw new Error("The selected model did not return a valid summary");
      if (conflict) {
        history = [
          ...history,
          { role: "user", content: "A newer message arrived while summarization was running." },
          { role: "assistant", content: "The newer exchange must remain untouched." },
        ];
      }
      return safeSummary;
    },
    hooks: {
      onPhase: async (next) => {
        setPhase(next);
        if (next === "prepared" && onPrepared) await onPrepared();
        await wait(90, activeController?.signal);
      },
    },
  });
}

function updateStats() {
  const inspected = inspectHistory(history);
  const chars = inspected.history.reduce((total, item) => total + item.content.length, 0);
  $("message-count").textContent = inspected.history.length.toLocaleString();
  $("token-count").textContent = Math.max(1, Math.ceil(chars / 4)).toLocaleString();
}

function resetDialog() {
  $("loading").hidden = true;
  $("unavailable").hidden = true;
  $("content").hidden = false;
  $("recovery").hidden = true;
  $("too-short").hidden = true;
  $("transaction").hidden = true;
  $("transaction").className = "transaction";
  $("progress").hidden = true;
  $("safety").hidden = false;
  $("cancel-run").hidden = true;
  $("dismiss").hidden = false;
  $("dismiss").textContent = "Cancel";
  $("submit").hidden = false;
  $("submit").disabled = false;
  $("model-fieldset").disabled = false;
  phase = "idle";
  updateStats();
}

function showTransaction(kind, title, copy) {
  const transaction = $("transaction");
  transaction.hidden = false;
  transaction.className = `transaction ${["rollback", "success", "conflict"].includes(kind) ? kind : ""}`;
  $("transaction-icon").innerHTML = kind === "progress" ? '<span class="spinner"></span>' : kind === "success" ? "✓" : kind === "conflict" ? "↯" : "↶";
  $("transaction-title").textContent = title;
  $("transaction-copy").textContent = copy;
}

function showResult(kind, copy) {
  showTransaction(
    kind,
    kind === "success" ? "Compaction complete" : kind === "conflict" ? "Newer history preserved" : "Original history restored",
    copy,
  );
  $("progress").hidden = true;
  $("safety").hidden = true;
  $("cancel-run").hidden = true;
  $("dismiss").hidden = false;
  $("dismiss").textContent = "Done";
  $("submit").hidden = true;
  $("model-fieldset").disabled = true;
  updateStats();
  state = kind;
  document.body.dataset.state = state;
  document.body.dataset.ready = "true";
}

function openDialog(next = "confirm") {
  previouslyFocused = document.activeElement;
  resetDialog();
  state = next;
  document.body.dataset.state = state;
  layer.hidden = false;
  document.body.style.overflow = "hidden";
  requestAnimationFrame(() => $("preset").focus());
}

function closeDialog() {
  if (activeController) return;
  layer.hidden = true;
  document.body.style.overflow = "";
  state = "before";
  document.body.dataset.state = state;
  previouslyFocused?.focus();
}

async function runCompaction(options = {}) {
  activeController = new AbortController();
  $("model-fieldset").disabled = true;
  $("submit").hidden = true;
  $("dismiss").hidden = true;
  $("cancel-run").hidden = false;
  $("cancel-run").focus();
  setPhase("backup");
  try {
    await runtime(options).compact(contextId, { signal: activeController.signal });
    showResult("success", "The checksummed replacement was committed and the temporary backup journal was removed.");
  } catch (error) {
    const conflict = error?.name === "CompactionConflictError";
    showResult(conflict ? "conflict" : "rollback", conflict
      ? "Chat changed during summarization. No replacement was written and the newer exchange was preserved exactly."
      : error?.name === "AbortError"
        ? "Compaction was cancelled. The original conversation is byte-equivalent to the verified backup."
        : "The model phase failed. The original conversation was restored from the verified backup.");
  } finally {
    activeController = null;
  }
}

async function showRecovery() {
  let captured = null;
  activeController = new AbortController();
  try {
    await runtime({
      onPrepared: async () => {
        captured = storage().getItem(journalKey);
        throw new Error("simulated tab close after prepared journal");
      },
    }).compact(contextId, { signal: activeController.signal });
  } catch (_error) {
    // Reinsert the exact prepared journal to model a reload after the last durable write.
  } finally {
    activeController = null;
  }
  if (!captured) throw new Error("Prepared recovery journal was not captured");
  storage().setItem(journalKey, captured);
  history = sourceHistory();
  const recovered = await runtime().recover(contextId);
  resetDialog();
  $("recovery").hidden = false;
  $("recovery").innerHTML = `<strong>Interrupted transaction recovered</strong><span>Validated journal and deterministically ${recovered.action} the prepared replacement.</span>`;
  showResult("success", "Reload recovery completed and the validated journal was removed.");
  state = "recovery";
  document.body.dataset.state = state;
}

function showLoading() {
  openDialog("loading");
  $("loading").hidden = false;
  $("content").hidden = true;
  $("submit").disabled = true;
  document.body.dataset.ready = "true";
}

function showUnavailable() {
  openDialog("unavailable");
  $("unavailable").hidden = false;
  $("content").hidden = true;
  $("submit").disabled = true;
  document.body.dataset.ready = "true";
}

function showShort() {
  history = [
    { role: "system", content: "Preserve safety." },
    { role: "assistant", content: "A compact summary already represents this chat." },
  ];
  openDialog("short");
  updateStats();
  $("too-short").hidden = false;
  $("submit").disabled = true;
  document.body.dataset.ready = "true";
}

$("compact-action").addEventListener("click", () => openDialog("confirm"));
$("modal-close").addEventListener("click", closeDialog);
$("dismiss").addEventListener("click", closeDialog);
$("submit").addEventListener("click", () => runCompaction());
$("cancel-run").addEventListener("click", () => activeController?.abort());
layer.addEventListener("mousedown", (event) => { if (event.target === layer) closeDialog(); });

document.addEventListener("keydown", (event) => {
  if (layer.hidden) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeDialog();
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [...dialog.querySelectorAll(focusableSelector)].filter((node) => !node.hidden && node.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});

async function initialize() {
  storage().removeItem(journalKey);
  document.body.dataset.state = requestedState;
  if (requestedState === "before") {
    document.body.dataset.ready = "true";
    $("compact-action").focus();
    return;
  }
  if (requestedState === "loading") return showLoading();
  if (requestedState === "unavailable") return showUnavailable();
  if (requestedState === "short") return showShort();
  openDialog(requestedState);
  if (requestedState === "confirm") { document.body.dataset.ready = "true"; return; }
  if (requestedState === "progress") { void runCompaction({ hold: true }); return; }
  if (requestedState === "success") { await runCompaction(); return; }
  if (requestedState === "rollback") { await runCompaction({ fail: true }); return; }
  if (requestedState === "conflict") { await runCompaction({ conflict: true }); return; }
  if (requestedState === "recovery") { await showRecovery(); return; }
  throw new Error(`Unknown evidence state: ${requestedState}`);
}

initialize().catch((error) => {
  document.body.dataset.error = error.message;
  document.body.dataset.ready = "true";
  showUnavailable();
});
