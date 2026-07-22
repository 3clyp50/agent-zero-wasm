export const MAX_SPEECH_TRANSCRIPT_CHARS = 4096;
export const MAX_SPEECH_RAW_CHARS = 16384;
export const MAX_SPEECH_RESULTS = 128;
export const MAX_SPEECH_SEGMENT_CHARS = 512;

const VALID_MESSAGE_MODES = new Set(["draft", "send"]);
const CONTROL_OR_BIDI = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

export function cleanSpeechTranscript(value) {
  const text = String(value ?? "")
    .slice(0, MAX_SPEECH_RAW_CHARS)
    .normalize("NFKC")
    .replace(CONTROL_OR_BIDI, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, MAX_SPEECH_TRANSCRIPT_CHARS).trim();
}

export function normalizeSpeechLanguage(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.toLowerCase() === "auto") return "";
  CONTROL_OR_BIDI.lastIndex = 0;
  const hasUnsafeControls = CONTROL_OR_BIDI.test(raw);
  CONTROL_OR_BIDI.lastIndex = 0;
  if (raw.length > 64 || hasUnsafeControls) return "en-US";
  try {
    const [canonical] = Intl.getCanonicalLocales(raw);
    return canonical && canonical.length <= 64 ? canonical : "en-US";
  } catch (_error) {
    return "en-US";
  }
}

function speechConfig(value = {}) {
  return Object.freeze({
    language: normalizeSpeechLanguage(value.language ?? value.lang ?? "en-US"),
    continuous: value.continuous === true,
    interim: value.interim === true || value.interim_results === true,
    messageMode: VALID_MESSAGE_MODES.has(value.message_mode)
      ? value.message_mode
      : VALID_MESSAGE_MODES.has(value.messageMode)
        ? value.messageMode
        : "draft",
  });
}

function publicError(code) {
  if (code === "not-allowed" || code === "service-not-allowed") {
    return {
      state: "denied",
      message: "Microphone permission was denied by the browser.",
    };
  }
  if (code === "audio-capture") {
    return { state: "error", message: "No microphone is available to Speech Recognition." };
  }
  if (code === "no-speech") {
    return { state: "error", message: "No speech was detected." };
  }
  if (code === "network") {
    return { state: "error", message: "The browser speech service could not be reached." };
  }
  if (code === "language-not-supported") {
    return { state: "error", message: "The selected speech language is not supported." };
  }
  return { state: "error", message: "Speech Recognition stopped unexpectedly." };
}

function readResult(result) {
  try {
    return cleanSpeechTranscript(
      result?.[0]?.transcript ?? result?.item?.(0)?.transcript ?? "",
    ).slice(0, MAX_SPEECH_SEGMENT_CHARS);
  } catch (_error) {
    return "";
  }
}

export function createSpeechRuntime({
  Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null,
  insertDraft = async () => {},
  sendMessage = async () => {},
  storage: _storage = null,
  onChange = () => {},
  setTimer = globalThis.setTimeout?.bind(globalThis),
  clearTimer = globalThis.clearTimeout?.bind(globalThis),
  stopFallbackMs = 1500,
} = {}) {
  let state = Recognition ? "idle" : "unavailable";
  let reason = Recognition
    ? "Browser Speech Recognition is available."
    : "This browser does not provide SpeechRecognition or webkitSpeechRecognition.";
  let active = null;
  let sequence = 0;
  let delivery = Promise.resolve();
  let busy = false;

  const snapshot = () => Object.freeze({
    supported: Boolean(Recognition),
    state,
    reason,
    active: Boolean(active),
    preview: active?.preview || "",
    language: active?.config.language || "",
    continuous: active?.config.continuous || false,
    interim: active?.config.interim || false,
    messageMode: active?.config.messageMode || "draft",
  });

  const notify = () => {
    try { onChange(snapshot()); } catch (_error) { /* UI observers are non-critical. */ }
  };

  const setState = (nextState, nextReason) => {
    state = nextState;
    reason = nextReason;
    notify();
  };

  const detach = (session) => {
    const recognition = session.recognition;
    recognition.onstart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
  };

  const transcriptFor = (session) => cleanSpeechTranscript(
    [...session.finalByIndex.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, text]) => text)
      .join(" "),
  );

  const finish = (session, { deliver = true, terminalState = "idle", terminalReason = "Microphone standby." } = {}) => {
    if (!session || session.finished) return delivery;
    session.finished = true;
    if (session.stopTimer != null) clearTimer?.(session.stopTimer);
    session.stopTimer = null;
    detach(session);
    if (active === session) active = null;
    const transcript = deliver ? transcriptFor(session) : "";
    session.finalByIndex.clear();
    session.preview = "";

    if (!transcript) {
      busy = false;
      setState(terminalState, terminalReason);
      return delivery;
    }

    setState("stopping", "Delivering the final transcript.");
    const callback = session.config.messageMode === "send" ? sendMessage : insertDraft;
    delivery = Promise.resolve()
      .then(() => callback(transcript))
      .then(() => {
        if (!active) setState("idle", "Microphone standby.");
      })
      .catch(() => {
        if (!active) setState("error", "The final transcript could not be delivered.");
      })
      .finally(() => {
        busy = false;
      });
    return delivery;
  };

  const abortSession = (session, terminalState = "idle", terminalReason = "Microphone standby.") => {
    if (!session || session.finished) return;
    finish(session, { deliver: false, terminalState, terminalReason });
    try { session.recognition.abort?.(); } catch (_error) { /* Already stopped. */ }
  };

  const start = (options = {}) => {
    if (!Recognition) {
      setState("unavailable", "This browser does not provide SpeechRecognition or webkitSpeechRecognition.");
      return { ok: false, reason: "unavailable" };
    }
    if (busy || active) return { ok: false, reason: "already-active" };

    const config = speechConfig(options);
    let recognition;
    try {
      recognition = new Recognition();
    } catch (_error) {
      setState("error", "Speech Recognition could not be initialized.");
      return { ok: false, reason: "initialization-failed" };
    }

    const session = {
      id: ++sequence,
      recognition,
      config,
      finalByIndex: new Map(),
      preview: "",
      finished: false,
      stopTimer: null,
    };
    active = session;
    busy = true;
    recognition.lang = config.language;
    recognition.continuous = config.continuous;
    recognition.interimResults = config.interim;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (active === session && !session.finished) {
        setState("listening", "Listening in this browser tab.");
      }
    };
    recognition.onresult = (event) => {
      if (active !== session || session.finished) return;
      const results = event?.results || [];
      const resultLength = Math.min(
        MAX_SPEECH_RESULTS,
        Math.max(0, Number.isFinite(Number(results.length)) ? Math.trunc(Number(results.length)) : 0),
      );
      const resultIndex = Math.min(
        resultLength,
        Math.max(0, Number.isFinite(Number(event?.resultIndex)) ? Math.trunc(Number(event.resultIndex)) : 0),
      );
      const interim = [];
      for (let index = resultIndex; index < resultLength; index += 1) {
        const result = results[index];
        const text = readResult(result);
        if (!text) continue;
        if (result.isFinal) session.finalByIndex.set(index, text);
        else interim.push(text);
      }
      session.preview = cleanSpeechTranscript(`${transcriptFor(session)} ${interim.join(" ")}`);
      notify();
    };
    recognition.onerror = (event) => {
      if (active !== session || session.finished) return;
      const failure = publicError(String(event?.error || "unknown"));
      abortSession(session, failure.state, failure.message);
    };
    recognition.onend = () => {
      if (active === session && !session.finished) void finish(session);
    };

    setState("starting", "Requesting microphone access from the browser.");
    try {
      recognition.start();
    } catch (error) {
      const denied = error?.name === "NotAllowedError" || error?.name === "SecurityError";
      abortSession(
        session,
        denied ? "denied" : "error",
        denied
          ? "Microphone permission was denied by the browser."
          : "Speech Recognition could not be started.",
      );
      return { ok: false, reason: denied ? "permission-denied" : "start-failed" };
    }
    return { ok: true, sessionId: session.id };
  };

  const stop = () => {
    const session = active;
    if (!session || session.finished) return false;
    setState("stopping", "Stopping Speech Recognition.");
    try {
      session.recognition.stop();
    } catch (_error) {
      void finish(session);
    }
    if (!session.finished && active === session && typeof setTimer === "function") {
      const boundedDelay = Math.min(5000, Math.max(100, Number(stopFallbackMs) || 1500));
      session.stopTimer = setTimer(() => {
        if (active === session && !session.finished) void finish(session);
      }, boundedDelay);
    }
    return true;
  };

  const cancel = () => {
    const session = active;
    if (!session || session.finished) return false;
    abortSession(session);
    return true;
  };

  return Object.freeze({
    start,
    stop,
    cancel,
    dispose: cancel,
    snapshot,
    whenSettled: () => delivery,
  });
}
