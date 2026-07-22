#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 120_000;
const CDP_CALL_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 100;

export const SMOKE_SURFACES = Object.freeze([
  "header-more",
  "model-presets",
  "skills",
  "composer",
  "offline-python-turn",
]);

export function validateSmokeUrl(value) {
  const url = new URL(String(value || ""));
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("The browser smoke URL must use HTTP or HTTPS");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error("The browser smoke only connects to a loopback URL");
  }
  if (url.username || url.password) {
    throw new Error("The browser smoke URL must not contain credentials");
  }
  url.hash = "";
  return url.href;
}

export function isUnexpectedNetworkFailure(event = {}) {
  if (event.canceled) return false;
  return event.errorText !== "net::ERR_ABORTED";
}

export function findChromeBinary(environment = process.env) {
  if (environment.CHROME_BIN) return environment.CHROME_BIN;
  for (const candidate of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    const result = spawnSync("which", [candidate], { encoding: "utf8" });
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  }
  throw new Error("Chrome or Chromium was not found; set CHROME_BIN to its executable");
}

class CdpClient {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl;
    this.socket = null;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.webSocketUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("Could not connect to the Chrome DevTools endpoint"));
      };
      const cleanup = () => {
        this.socket.removeEventListener("open", onOpen);
        this.socket.removeEventListener("error", onError);
      };
      this.socket.addEventListener("open", onOpen, { once: true });
      this.socket.addEventListener("error", onError, { once: true });
    });
    this.socket.addEventListener("message", (event) => this.handleMessage(event.data));
    this.socket.addEventListener("close", () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timeout);
        request.reject(new Error("Chrome DevTools connection closed"));
      }
      this.pending.clear();
    });
  }

  handleMessage(raw) {
    const message = JSON.parse(String(raw));
    if (message.id) {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) {
        request.reject(new Error(`${request.method}: ${message.error.message}`));
      } else {
        request.resolve(message.result || {});
      }
      return;
    }
    for (const listener of this.listeners.get(message.method) || []) {
      listener(message.params || {});
    }
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) || [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }

  call(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} exceeded ${CDP_CALL_TIMEOUT_MS} ms`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { method, resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.socket?.close();
  }
}

function textFromRemoteArgs(args = []) {
  return args.map((arg) => {
    if (typeof arg.value === "string") return arg.value;
    if (arg.value !== undefined) return JSON.stringify(arg.value);
    return arg.description || arg.type || "unknown";
  }).join(" ");
}

async function waitForDevToolsPort(profile, child, timeoutMs = 15_000) {
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Chrome exited with code ${child.exitCode}`);
    try {
      const [port] = (await readFile(portFile, "utf8")).trim().split(/\r?\n/);
      if (/^\d+$/.test(port)) return Number(port);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error("Chrome did not publish its DevTools port");
}

function childExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

async function waitForChildExit(child, timeoutMs) {
  if (childExited(child)) return true;
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    const timeout = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(childExited(child));
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

export async function stopChrome(child, options = {}) {
  if (childExited(child)) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, options.graceMs ?? 2_000)) return;
  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, options.killMs ?? 5_000))) {
    throw new Error("Chrome did not exit after SIGKILL");
  }
}

function visibleSelectorExpression(selector) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.closest('[hidden],[inert]')) return false;
    const style = getComputedStyle(element);
    return element.getClientRects().length > 0
      && style.display !== 'none'
      && style.visibility !== 'hidden';
  })()`;
}

async function evaluate(cdp, expression) {
  const result = await cdp.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || "Browser evaluation failed";
    throw new Error(detail);
  }
  return result.result?.value;
}

async function waitFor(cdp, description, expression, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(cdp, expression)) return;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await delay(POLL_INTERVAL_MS);
  }
  const suffix = lastError ? `: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${description}${suffix}`);
}

async function click(cdp, selector, description = selector) {
  await waitFor(cdp, description, visibleSelectorExpression(selector));
  const clicked = await evaluate(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.disabled) return false;
    element.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`Could not click ${description}`);
}

async function closeTopModal(cdp) {
  const before = await evaluate(cdp, "document.querySelectorAll('.modal.show').length");
  if (!before) return;
  const closed = await evaluate(cdp, `(() => {
    const modals = [...document.querySelectorAll('.modal.show')];
    const top = modals.at(-1);
    const button = top?.querySelector('.modal-close');
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!closed) throw new Error("The top modal has no close control");
  await waitFor(
    cdp,
    "top modal to close",
    `document.querySelectorAll('.modal.show').length < ${Number(before)}`,
    10_000,
  );
}

async function runSurfaceJourney(cdp, log) {
  await waitFor(cdp, "Agent Zero header", visibleSelectorExpression("#header-more"));
  await click(cdp, "#header-more", "More options");
  await waitFor(
    cdp,
    "More dropdown",
    `(() => {
      const menu = document.querySelector('#sidebar-quick-actions-dropdown');
      const text = menu?.innerText || '';
      return menu?.getClientRects().length > 0
        && ['Dashboard', 'Projects', 'Files', 'Tasks', 'Settings', 'Chat Actions'].every((item) => text.includes(item))
        && !text.includes('Restart WASM Runtime');
    })()`,
  );
  await click(cdp, "#sidebar-chat-actions-toggle", "Chat Actions");
  await waitFor(cdp, "Chat Actions panel", visibleSelectorExpression("#sidebar-chat-actions-panel"));
  const newChatClicked = await evaluate(cdp, `(() => {
    const panel = document.querySelector('#sidebar-chat-actions-panel');
    const button = [...(panel?.querySelectorAll('button') || [])]
      .find((item) => item.innerText.includes('New Chat'));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!newChatClicked) throw new Error("More > Chat Actions did not expose New Chat");
  await waitFor(
    cdp,
    "new chat composer",
    `Boolean(globalThis.Alpine?.store?.('chats')?.selected
      && document.querySelector('#chat-input')
      && document.querySelector('#send-button'))`,
  );
  log("header-more");

  await waitFor(
    cdp,
    "offline WebAssembly runtime",
    `globalThis.agentZeroRuntime?.getStatus?.()?.state === 'ready'
      && globalThis.agentZeroRuntime?.getConfig?.()?.endpoint === 'mock://agent-zero'`,
  );

  await click(cdp, "#header-settings", "Settings");
  await click(cdp, "button[aria-label='Open Model Presets']", "Model Presets");
  await waitFor(
    cdp,
    "complete Model Presets editor",
    `(() => {
      const editor = document.querySelector('.preset-editor');
      const text = editor?.innerText || '';
      const options = [...(editor?.querySelectorAll('select option') || [])].map((item) => item.textContent.trim());
      return editor?.getClientRects().length > 0
        && ['Main Model', 'Utility Model', 'Embedding Model'].every((item) => text.includes(item))
        && options.includes('WebAssembly Offline');
    })()`,
  );
  log("model-presets");
  await closeTopModal(cdp);

  await click(cdp, "button[aria-label='Open Skills']", "Skills");
  await waitFor(
    cdp,
    "Skills catalog",
    `(() => {
      const layout = document.querySelector('.skills-layout');
      const names = [...(layout?.querySelectorAll('.skills-catalog-row .skills-row-title') || [])]
        .map((item) => item.textContent.trim());
      const importButton = [...(layout?.querySelectorAll('button') || [])]
        .find((item) => item.innerText.includes('Import SKILL.md'));
      const modalTitle = layout?.closest('.modal')?.querySelector('.modal-title')?.textContent.trim();
      const background = document.querySelector('body > .container');
      const search = layout?.querySelector('.skills-search input');
      return layout?.getClientRects().length > 0
        && names.includes('Persistent Workspace Files')
        && names.includes('Pyodide Python')
        && importButton && !importButton.disabled
        && modalTitle === 'Skills'
        && search?.getAttribute('aria-label') === 'Search skills'
        && background?.hasAttribute('inert')
        && background?.getAttribute('aria-hidden') === 'true';
    })()`,
  );
  const searched = await evaluate(cdp, `(() => {
    const input = document.querySelector('.skills-search input');
    if (!input) return false;
    input.value = 'Pyodide';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  if (!searched) throw new Error("Skills search is unavailable");
  await waitFor(
    cdp,
    "filtered Skills result",
    `(() => {
      const rows = [...document.querySelectorAll('.skills-catalog-row')]
        .filter((item) => item.getClientRects().length > 0);
      const row = rows[0];
      const checkbox = row?.querySelector('input[type="checkbox"]');
      const checkboxTarget = checkbox?.closest('.skills-checkbox')?.getBoundingClientRect();
      const labels = [...(row?.querySelectorAll('button[aria-label]') || [])]
        .map((item) => item.getAttribute('aria-label'));
      return rows.length === 1
        && row.innerText.includes('Pyodide Python')
        && checkbox?.getAttribute('aria-label')?.includes('Pyodide Python')
        && checkboxTarget?.width >= 44
        && checkboxTarget?.height >= 44
        && labels.some((label) => label?.includes('Pyodide Python'));
    })()`,
    10_000,
  );
  log("skills");
  await closeTopModal(cdp);
  await closeTopModal(cdp);

  await waitFor(cdp, "composer after modal close", visibleSelectorExpression("#chat-input"));
  await click(cdp, ".chat-more-trigger", "Composer More");
  await waitFor(cdp, "Skills chat action", visibleSelectorExpression("#skills-chat-more-item"));
  await click(cdp, "#skills-chat-more-item", "Skills chat action");
  await waitFor(
    cdp,
    "chat Skills dialog",
    `(() => {
      const modal = [...document.querySelectorAll('.modal.show')].at(-1);
      return modal?.querySelector('.modal-title')?.textContent.trim() === 'Skills'
        && document.querySelector('body > .container')?.hasAttribute('inert');
    })()`,
  );
  await closeTopModal(cdp);
  await waitFor(
    cdp,
    "Skills opener focus restoration",
    `document.activeElement?.classList?.contains('chat-more-trigger')
      && !document.querySelector('body > .container')?.hasAttribute('inert')
      && document.querySelector('body > .container')?.getAttribute('aria-hidden') !== 'true'`,
  );

  const composed = await evaluate(cdp, `(() => {
    const editor = document.querySelector('#chat-input');
    if (!editor) return false;
    editor.focus();
    editor.textContent = 'Demonstrate the Python tool.';
    editor.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: 'Demonstrate the Python tool.',
    }));
    return globalThis.Alpine?.store?.('chatInput')?.message === 'Demonstrate the Python tool.';
  })()`);
  if (!composed) throw new Error("Composer did not accept the smoke prompt");
  log("composer");

  await click(cdp, "#send-button", "Send message");
  await waitFor(
    cdp,
    "first settled offline Python result 5050",
    `(() => {
      const history = document.querySelector('#chat-history')?.innerText || '';
      const status = globalThis.agentZeroRuntime?.getStatus?.() || {};
      const activeControl = [...document.querySelectorAll('.chat-bottom-actions-bar button')]
        .some((item) => /Pause Agent|Resume Agent|Nudge/.test(item.innerText) && item.getClientRects().length > 0);
      return history.includes('5050')
        && status.state === 'ready'
        && !globalThis.Alpine?.store?.('chatInput')?.progressActive
        && !activeControl;
    })()`,
  );
  const firstResultCount = await evaluate(
    cdp,
    `(document.querySelector('#chat-history')?.innerText.match(/5050/g) || []).length`,
  );
  const recomposed = await evaluate(cdp, `(() => {
    const editor = document.querySelector('#chat-input');
    if (!editor) return false;
    editor.focus();
    editor.textContent = 'Run the Python demonstration once more.';
    editor.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: 'Run the Python demonstration once more.',
    }));
    return globalThis.Alpine?.store?.('chatInput')?.message === 'Run the Python demonstration once more.';
  })()`);
  if (!recomposed) throw new Error("Composer did not accept the second smoke prompt");
  await click(cdp, "#send-button", "Send second message");
  await waitFor(
    cdp,
    "second settled offline Python result 5050",
    `(() => {
      const history = document.querySelector('#chat-history')?.innerText || '';
      const status = globalThis.agentZeroRuntime?.getStatus?.() || {};
      const activeControl = [...document.querySelectorAll('.chat-bottom-actions-bar button')]
        .some((item) => /Pause Agent|Resume Agent|Nudge/.test(item.innerText) && item.getClientRects().length > 0);
      return (history.match(/5050/g) || []).length > ${Number(firstResultCount)}
        && status.state === 'ready'
        && !globalThis.Alpine?.store?.('chatInput')?.progressActive
        && !activeControl;
    })()`,
  );
  await delay(500);
  log("offline-python-turn");
}

export async function runBrowserSmoke(rawUrl, options = {}) {
  const url = validateSmokeUrl(rawUrl);
  const chrome = findChromeBinary(options.environment);
  const profile = await mkdtemp(join(tmpdir(), "agent-zero-wasm-smoke-"));
  const stderr = [];
  let child = null;
  let cdp = null;

  try {
    child = spawn(chrome, [
      "--headless=new",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-sync",
      "--no-default-browser-check",
      "--no-first-run",
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--window-size=1440,900",
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr.push(chunk);
      if (stderr.join("").length > 8_000) stderr.shift();
    });

    const port = await waitForDevToolsPort(profile, child);
    const response = await fetch(
      `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
      { method: "PUT" },
    );
    if (!response.ok) throw new Error(`Chrome target creation returned HTTP ${response.status}`);
    const target = await response.json();
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    const diagnostics = [];
    const requestUrls = new Map();
    cdp.on("Runtime.exceptionThrown", (event) => {
      diagnostics.push(`page exception: ${event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || "unknown"}`);
    });
    cdp.on("Runtime.consoleAPICalled", (event) => {
      if (event.type === "error" || event.type === "assert") {
        diagnostics.push(`console ${event.type}: ${textFromRemoteArgs(event.args)}`);
      }
    });
    cdp.on("Log.entryAdded", (event) => {
      if (event.entry?.level === "error") diagnostics.push(`browser log: ${event.entry.text}`);
    });
    cdp.on("Network.requestWillBeSent", (event) => {
      if (event.requestId && event.request?.url) requestUrls.set(event.requestId, event.request.url);
    });
    cdp.on("Network.loadingFailed", (event) => {
      if (isUnexpectedNetworkFailure(event)) {
        diagnostics.push(`request failed: ${event.errorText} ${requestUrls.get(event.requestId) || "(unknown URL)"}`);
      }
      requestUrls.delete(event.requestId);
    });
    cdp.on("Network.responseReceived", (event) => {
      const status = Number(event.response?.status || 0);
      if (status >= 400) diagnostics.push(`HTTP ${status}: ${event.response.url}`);
    });
    cdp.on("Network.loadingFinished", (event) => requestUrls.delete(event.requestId));

    await Promise.all([
      cdp.call("Runtime.enable"),
      cdp.call("Log.enable"),
      cdp.call("Network.enable"),
      cdp.call("Page.enable"),
    ]);
    await cdp.call("Page.navigate", { url });
    await waitFor(cdp, "document load", "document.readyState === 'complete'", 30_000);

    const completed = [];
    await runSurfaceJourney(cdp, (surface) => {
      completed.push(surface);
      options.onProgress?.(surface);
    });
    if (diagnostics.length) {
      throw new Error(`Browser diagnostics were not clean:\n${[...new Set(diagnostics)].join("\n")}`);
    }
    return { completed, url };
  } catch (error) {
    const chromeOutput = stderr.join("").trim();
    if (chromeOutput) error.message += `\nChrome stderr (tail):\n${chromeOutput}`;
    throw error;
  } finally {
    cdp?.close();
    await stopChrome(child);
    await rm(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

async function main() {
  const url = process.argv[2] || process.env.A0_WASM_URL;
  if (!url) {
    throw new Error("Usage: node wasm/browser-smoke.mjs http://127.0.0.1:<port>/");
  }
  const result = await runBrowserSmoke(url, {
    onProgress: (surface) => process.stdout.write(`ok ${surface}\n`),
  });
  process.stdout.write(`PASS Agent Zero WASM browser smoke (${result.url})\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    process.stderr.write(`FAIL Agent Zero WASM browser smoke\n${error.stack || error}\n`);
    process.exitCode = 1;
  });
}
