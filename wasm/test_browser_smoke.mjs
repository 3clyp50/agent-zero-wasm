import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  SMOKE_SURFACES,
  isUnexpectedNetworkFailure,
  stopChrome,
  validateSmokeUrl,
} from "./browser-smoke.mjs";

test("browser smoke is loopback-only and strips URL fragments", () => {
  assert.equal(validateSmokeUrl("http://127.0.0.1:8080/#ignored"), "http://127.0.0.1:8080/");
  assert.equal(validateSmokeUrl("http://localhost:8766/path"), "http://localhost:8766/path");
  assert.equal(validateSmokeUrl("http://[::1]:8080/"), "http://[::1]:8080/");
  assert.throws(() => validateSmokeUrl("file:///tmp/index.html"), /HTTP or HTTPS/);
  assert.throws(() => validateSmokeUrl("https://example.com/"), /loopback/);
  assert.throws(() => validateSmokeUrl("http://user:pass@localhost:8080/"), /credentials/);
});

test("browser smoke ignores only expected browser cancellations", () => {
  assert.equal(isUnexpectedNetworkFailure({ canceled: true, errorText: "net::ERR_FAILED" }), false);
  assert.equal(isUnexpectedNetworkFailure({ errorText: "net::ERR_ABORTED" }), false);
  assert.equal(isUnexpectedNetworkFailure({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }), true);
  assert.equal(isUnexpectedNetworkFailure({ errorText: "net::ERR_CONNECTION_REFUSED" }), true);
});

test("browser smoke owns the complete requested surface journey", () => {
  assert.deepEqual(SMOKE_SURFACES, [
    "header-more",
    "model-presets",
    "skills",
    "composer",
    "offline-python-turn",
  ]);
});

test("browser smoke awaits signal-based Chrome exit before profile cleanup", async () => {
  class SignalOnlyChild extends EventEmitter {
    exitCode = null;
    signalCode = null;
    signals = [];
    exitPublished = false;

    kill(signal) {
      this.signals.push(signal);
      if (signal === "SIGKILL") {
        setTimeout(() => {
          this.signalCode = signal;
          this.exitPublished = true;
          this.emit("exit", null, signal);
        }, 10);
      }
      return true;
    }
  }

  const child = new SignalOnlyChild();
  await stopChrome(child, { graceMs: 1, killMs: 100 });
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.exitPublished, true);
  assert.equal(child.signalCode, "SIGKILL");
});
