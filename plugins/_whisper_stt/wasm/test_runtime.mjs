import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  MAX_SPEECH_RAW_CHARS,
  MAX_SPEECH_RESULTS,
  MAX_SPEECH_TRANSCRIPT_CHARS,
  cleanSpeechTranscript,
  createSpeechRuntime,
  normalizeSpeechLanguage,
} from "./runtime.js";
import { createComposerDelivery } from "./composer-delivery.js";
import { reconcileSpeechProvider } from "./provider-lifecycle.js";

function fakeRecognitionHarness({ abortEnds = false, stopEnds = false } = {}) {
  const instances = [];
  class Recognition {
    constructor() {
      this.startCalls = 0;
      this.stopCalls = 0;
      this.abortCalls = 0;
      instances.push(this);
    }
    start() { this.startCalls += 1; }
    stop() {
      this.stopCalls += 1;
      if (stopEnds) this.onend?.();
    }
    abort() {
      this.abortCalls += 1;
      if (abortEnds) this.onend?.();
    }
    emitStart() { this.onstart?.(); }
    emitResult(entries) {
      const results = entries.map(({ text, final = true }) => {
        const result = [{ transcript: text }];
        result.isFinal = final;
        return result;
      });
      this.onresult?.({ resultIndex: 0, results });
    }
    emitError(error) { this.onerror?.({ error }); }
    emitEnd() { this.onend?.(); }
  }
  return { Recognition, instances };
}

test("unsupported browsers stay truthfully unavailable", () => {
  const runtime = createSpeechRuntime({ Recognition: null });
  assert.equal(runtime.snapshot().state, "unavailable");
  assert.match(runtime.snapshot().reason, /does not provide/);
  assert.deepEqual(runtime.start(), { ok: false, reason: "unavailable" });
});

test("draft mode configures recognition and inserts one final transcript", async () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const drafts = [];
  const runtime = createSpeechRuntime({ Recognition, insertDraft: (text) => drafts.push(text) });
  assert.equal(runtime.start({ language: "it-IT", continuous: true, interim_results: true, message_mode: "draft" }).ok, true);
  const recognition = instances[0];
  assert.equal(recognition.lang, "it-IT");
  assert.equal(recognition.continuous, true);
  assert.equal(recognition.interimResults, true);
  recognition.emitStart();
  assert.equal(runtime.snapshot().state, "listening");
  recognition.emitResult([{ text: "ciao", final: false }, { text: "mondo", final: true }]);
  assert.equal(runtime.snapshot().preview, "mondo ciao");
  recognition.emitResult([{ text: "ciao", final: true }, { text: "mondo", final: true }]);
  recognition.emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(drafts, ["ciao mondo"]);
  assert.equal(runtime.snapshot().state, "idle");
  assert.equal(runtime.snapshot().preview, "");
});

test("language tags are canonicalized while blank and auto use the browser default", () => {
  assert.equal(normalizeSpeechLanguage("it-it"), "it-IT");
  assert.equal(normalizeSpeechLanguage("zh-hant-tw"), "zh-Hant-TW");
  assert.equal(normalizeSpeechLanguage(""), "");
  assert.equal(normalizeSpeechLanguage("auto"), "");
  assert.equal(normalizeSpeechLanguage("<script>"), "en-US");
  assert.equal(normalizeSpeechLanguage("en\u0000-US"), "en-US");

  const { Recognition, instances } = fakeRecognitionHarness();
  const runtime = createSpeechRuntime({ Recognition });
  runtime.start({ language: "auto" });
  assert.equal(instances[0].lang, "");
  runtime.cancel();
});

test("send mode calls only immediate send once despite duplicate final/end events", async () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const drafts = [];
  const sent = [];
  const runtime = createSpeechRuntime({
    Recognition,
    insertDraft: (text) => drafts.push(text),
    sendMessage: (text) => sent.push(text),
  });
  runtime.start({ message_mode: "send" });
  instances[0].emitResult([{ text: "send this", final: true }]);
  instances[0].emitResult([{ text: "send this", final: true }]);
  instances[0].emitEnd();
  instances[0].emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(sent, ["send this"]);
  assert.deepEqual(drafts, []);
});

test("immediate send receives command-looking and HTML-looking speech as one literal string", async () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const sent = [];
  const runtime = createSpeechRuntime({ Recognition, sendMessage: (text) => sent.push(text) });
  runtime.start({ message_mode: "send" });
  instances[0].emitResult([{ text: "/goal <b>literal speech</b>", final: true }]);
  instances[0].emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(sent, ["/goal <b>literal speech</b>"]);
});

test("composer delivery appends drafts but bypasses command extensions for immediate send", async () => {
  const drafts = [];
  const sends = [];
  const delivery = createComposerDelivery({
    updateChatInput: (text) => drafts.push(text),
    sendMessage: (options) => sends.push(options),
  });
  delivery.insertDraft("<b>draft text</b>");
  delivery.sendLiteral("/goal literal command-looking speech");
  assert.deepEqual(drafts, ["<b>draft text</b>"]);
  assert.deepEqual(sends, [{
    message: "/goal literal command-looking speech",
    skipExtensions: true,
  }]);
});

test("duplicate starts are rejected without constructing another session", () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const runtime = createSpeechRuntime({ Recognition });
  assert.equal(runtime.start().ok, true);
  assert.deepEqual(runtime.start(), { ok: false, reason: "already-active" });
  assert.equal(instances.length, 1);
});

test("permission denial and public errors clean the session without delivery", async () => {
  for (const [code, expectedState] of [["not-allowed", "denied"], ["network", "error"]]) {
    const { Recognition, instances } = fakeRecognitionHarness({ abortEnds: true });
    const delivered = [];
    const runtime = createSpeechRuntime({ Recognition, insertDraft: (text) => delivered.push(text) });
    runtime.start();
    const recognition = instances[0];
    recognition.emitResult([{ text: "must not leak", final: true }]);
    recognition.emitError(code);
    recognition.emitEnd();
    await runtime.whenSettled();
    assert.equal(runtime.snapshot().state, expectedState);
    assert.equal(recognition.abortCalls, 1);
    assert.deepEqual(delivered, []);
    assert.equal(recognition.onend, null);
  }
});

test("cancel wins an abort/end race and stop delivers once", async () => {
  const cancelledHarness = fakeRecognitionHarness({ abortEnds: true });
  const cancelled = [];
  const cancelledRuntime = createSpeechRuntime({
    Recognition: cancelledHarness.Recognition,
    insertDraft: (text) => cancelled.push(text),
  });
  cancelledRuntime.start();
  cancelledHarness.instances[0].emitResult([{ text: "cancel me", final: true }]);
  assert.equal(cancelledRuntime.cancel(), true);
  cancelledHarness.instances[0].emitEnd();
  await cancelledRuntime.whenSettled();
  assert.deepEqual(cancelled, []);
  assert.equal(cancelledHarness.instances[0].abortCalls, 1);

  const stoppedHarness = fakeRecognitionHarness({ stopEnds: true });
  const stopped = [];
  const stoppedRuntime = createSpeechRuntime({
    Recognition: stoppedHarness.Recognition,
    insertDraft: (text) => stopped.push(text),
  });
  stoppedRuntime.start();
  stoppedHarness.instances[0].emitResult([{ text: "keep me", final: true }]);
  assert.equal(stoppedRuntime.stop(), true);
  stoppedHarness.instances[0].emitEnd();
  await stoppedRuntime.whenSettled();
  assert.deepEqual(stopped, ["keep me"]);
  assert.equal(stoppedHarness.instances[0].stopCalls, 1);
});

test("dispose clears a session and the runtime can start cleanly again", async () => {
  const { Recognition, instances } = fakeRecognitionHarness({ abortEnds: true });
  const delivered = [];
  const runtime = createSpeechRuntime({ Recognition, insertDraft: (text) => delivered.push(text) });
  runtime.start();
  const first = instances[0];
  first.emitResult([{ text: "discarded on pagehide", final: true }]);
  runtime.dispose();
  first.emitEnd();

  assert.equal(runtime.start().ok, true);
  const second = instances[1];
  second.emitResult([{ text: "fresh session", final: true }]);
  second.emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(delivered, ["fresh session"]);
  assert.equal(first.onresult, null);
  assert.equal(second.onresult, null);
});

test("stop fallback bounds a browser that never emits end and ignores a late end", async () => {
  const timers = new Map();
  let timerId = 0;
  const { Recognition, instances } = fakeRecognitionHarness();
  const delivered = [];
  const runtime = createSpeechRuntime({
    Recognition,
    insertDraft: (text) => delivered.push(text),
    setTimer: (callback) => {
      const id = ++timerId;
      timers.set(id, callback);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    stopFallbackMs: 100,
  });
  runtime.start();
  const recognition = instances[0];
  recognition.emitResult([{ text: "bounded fallback", final: true }]);
  runtime.stop();
  assert.equal(runtime.snapshot().state, "stopping");
  assert.equal(timers.size, 1);
  for (const callback of [...timers.values()]) callback();
  recognition.emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(delivered, ["bounded fallback"]);
  assert.equal(recognition.onend, null);
});

test("synchronous browser permission failures use denied state and clean handlers", () => {
  const instances = [];
  class Recognition {
    constructor() { instances.push(this); }
    start() {
      const error = new Error("blocked");
      error.name = "NotAllowedError";
      throw error;
    }
    abort() { this.abortCalls = (this.abortCalls || 0) + 1; }
  }
  const runtime = createSpeechRuntime({ Recognition });
  assert.deepEqual(runtime.start(), { ok: false, reason: "permission-denied" });
  assert.equal(runtime.snapshot().state, "denied");
  assert.match(runtime.snapshot().reason, /denied/);
  assert.equal(instances[0].onstart, null);
  assert.equal(instances[0].abortCalls, 1);
});

test("transcripts are bounded plain text with controls and bidi overrides removed", async () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const delivered = [];
  const runtime = createSpeechRuntime({ Recognition, insertDraft: (text) => delivered.push(text) });
  const input = `<img src=x onerror=alert(1)>\u0000\u202e ${"x".repeat(MAX_SPEECH_TRANSCRIPT_CHARS + 500)}`;
  runtime.start();
  instances[0].emitResult([{ text: input, final: true }]);
  instances[0].emitEnd();
  await runtime.whenSettled();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].length <= MAX_SPEECH_TRANSCRIPT_CHARS, true);
  assert.equal(/[\x00\u202e]/.test(delivered[0]), false);
  assert.equal(delivered[0].startsWith("<img src=x onerror=alert(1)>"), true);
  assert.equal(cleanSpeechTranscript("<b>plain</b>"), "<b>plain</b>");
});

test("resultIndex and collection caps bound forged cumulative result events", async () => {
  const { Recognition, instances } = fakeRecognitionHarness();
  const delivered = [];
  const runtime = createSpeechRuntime({ Recognition, insertDraft: (text) => delivered.push(text) });
  runtime.start();
  const recognition = instances[0];
  recognition.emitResult([{ text: "first", final: true }]);

  let reads = 0;
  const entries = new Proxy({ length: 1_000_000 }, {
    get(target, key) {
      if (key === "length") return target.length;
      reads += 1;
      const index = Number(key);
      const result = [{ transcript: index === 0 ? "forged replacement" : "z".repeat(MAX_SPEECH_RAW_CHARS * 2) }];
      result.isFinal = true;
      return result;
    },
  });
  recognition.onresult({ resultIndex: 1, results: entries });
  recognition.emitEnd();
  await runtime.whenSettled();
  assert.equal(reads, MAX_SPEECH_RESULTS - 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].startsWith("first "), true);
  assert.equal(delivered[0].includes("forged replacement"), false);
  assert.equal(delivered[0].length <= MAX_SPEECH_TRANSCRIPT_CHARS, true);
});

test("runtime never reads or writes storage, media streams, audio, or persisted transcripts", async () => {
  const storage = new Proxy({}, { get() { throw new Error("storage touched"); } });
  const { Recognition, instances } = fakeRecognitionHarness();
  const drafts = [];
  const runtime = createSpeechRuntime({ Recognition, storage, insertDraft: (text) => drafts.push(text) });
  runtime.start();
  instances[0].emitResult([{ text: "ephemeral only", final: true }]);
  instances[0].emitEnd();
  await runtime.whenSettled();
  assert.deepEqual(drafts, ["ephemeral only"]);
  assert.equal(runtime.snapshot().preview, "");
  assert.equal(/getUserMedia|MediaRecorder|AudioContext|localStorage|indexedDB/.test(createSpeechRuntime.toString()), false);
});

test("provider reconciliation cancels and unregisters on disable, then registers once on enable", () => {
  const calls = [];
  const disabled = reconcileSpeechProvider({
    enabled: false,
    supported: true,
    runtimeReady: true,
    registered: true,
    register: () => calls.push("register"),
    cancel: () => calls.push("cancel"),
    unregister: () => calls.push("unregister"),
  });
  assert.equal(disabled, false);
  assert.deepEqual(calls, ["cancel", "unregister"]);

  const enabled = reconcileSpeechProvider({
    enabled: true,
    supported: true,
    runtimeReady: true,
    registered: false,
    register: () => calls.push("register"),
    cancel: () => calls.push("cancel-again"),
    unregister: () => calls.push("unregister-again"),
  });
  assert.equal(enabled, true);
  assert.deepEqual(calls, ["cancel", "unregister", "register"]);
});

test("provider reconciliation cannot register from a stale supported snapshot before runtime re-entry", () => {
  const calls = [];
  const stale = reconcileSpeechProvider({
    enabled: true,
    supported: true,
    runtimeReady: false,
    registered: false,
    register: () => calls.push("stale-register"),
    cancel: () => calls.push("cancel"),
    unregister: () => calls.push("unregister"),
  });
  assert.equal(stale, false);
  assert.deepEqual(calls, []);

  const reentered = reconcileSpeechProvider({
    enabled: true,
    supported: true,
    runtimeReady: true,
    registered: false,
    register: () => calls.push("fresh-register"),
    cancel: () => calls.push("cancel"),
    unregister: () => calls.push("unregister"),
  });
  assert.equal(reentered, true);
  assert.deepEqual(calls, ["fresh-register"]);
});

test("store source resets on pagehide and reinitializes the supported provider on bfcache pageshow", async () => {
  const source = await readFile(new URL("../webui/whisper-stt-store.js", import.meta.url), "utf8");
  assert.match(source, /addEventListener\("pagehide", this\._pageHideListener\)/);
  assert.match(source, /addEventListener\("pageshow", this\._pageShowListener\)/);
  assert.match(source, /event\?\.persisted && !this\.runtimeInitialized\) void this\.initRuntime\(\)/);
  assert.match(source, /this\.runtimeInitialized = false;/);
  assert.match(source, /if \(this\.runtime\) this\.syncProviderRegistration\(\)/);
  assert.match(source, /runtimeReady: Boolean\(this\.runtime\)/);
  assert.match(source, /this\.syncProviderRegistration\(\);/);
  assert.match(source, /supported: this\.supported/);
});
