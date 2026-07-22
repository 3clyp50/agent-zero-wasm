# Agent Zero WASM

Agent Zero WASM is a Docker-free browser edition. The agent loop and Python
tools run in Pyodide (`wasm32-emscripten`) inside a Web Worker; IndexedDB keeps
chat state and `/workspace` files on the current origin.

This standalone repository is derived from
[Agent Zero](https://github.com/agent0ai/agent-zero) and distributed under its
MIT license.

## Run

No build or package installation is required:

```bash
python wasm/serve.py
```

The server binds only to loopback, chooses an available port, and prints the
exact URL to open. To request a specific loopback port, use
`python wasm/serve.py --port 8080`.

The printed root URL serves Agent Zero's real WebUI and mounts the WASM bridge
and fixed, browser-safe plugin/extension ports on the same origin. Keep the default
`mock://agent-zero` endpoint and send any message for a zero-key/model-offline smoke
test: the agent will call `run_python` inside WASM and return the result. The first
load still needs network access to fetch pinned Pyodide assets and WebUI fonts; after
those browser caches are warm, the mock model path itself makes no network model call.

For a real model, enter its OpenAI-compatible Chat Completions URL, model name,
and API key. The endpoint must permit browser CORS requests. API keys are kept
only in an isolated provider Worker's memory, never enter the Python/tool
Worker, and are never persisted. Private, per-page channels isolate both the
runtime protocol and provider relay from Python code. The main page validates
runtime snapshots and API results, and owns the fixed extension/banner
allowlist before anything reaches the WebUI. Provider calls also have an
active-turn request budget. Keyed HTTP endpoints are rejected, so use HTTPS.
Credentials embedded in endpoint user-info, fragments, or
credential-named query parameters are rejected as well.

## Capability profile

| Available | Deliberately absent |
| --- | --- |
| Agent Zero WebUI and OpenAI-compatible agent/tool loop | Docker, backend runtime, and host filesystem access |
| Persistent Python WASM session, chats, and `/workspace` | Subprocesses, shell, native binaries, and raw sockets |
| Files, folders, paste/drop attachments, and message queue | Linux desktop and container browser |
| Provider catalog, model presets, search, advanced fields, and ephemeral Worker-only keys | Secret-bearing OAuth proxy flows and provider CORS bypasses |
| Fixed `_skills`, `_commands`, `_memory`, `_goal`, `_chat_compaction`, and `_whisper_stt` ports | Dynamic native plugin installation or arbitrary plugin discovery |
| Browser-local Projects and Tasks | MCP host transports, Remote Control, and inbound servers |
| Chat load/save, pause/resume, nudge, history/context inspection | Independent runtime restart; reload reconstructs the browser Workers |
| Browser-permitted HTTP fetch | Native-dependency tools and plugins |

This is a separate runtime target, not transparent parity with the Docker
image. Browser security and provider CORS remain the outer sandbox.

The port registry is declarative and repository-shipped. Crucial Agent Zero
features remain owned by their named core plugins under `plugins/<name>/wasm/`;
the browser runtime does not flatten them into an unrelated compatibility shim.
OAuth, MCP, Remote Control, native binaries, and host services stay hidden or
explicitly unavailable when the browser cannot honor their real contract.

## Check

```bash
python -m unittest discover -s wasm -p 'test_*.py'
node --test wasm/test_*.mjs plugins/*/wasm/test_*.mjs \
  wasm/ports/*/test_*.mjs \
  webui/components/chat/attachments/test_*.mjs \
  webui/js/test_*.mjs
```

The checks cover the model -> tool -> model loop, multipart and folder
attachments, private runtime transport, executable-output filtering, secret
non-persistence, workspace containment, the fixed plugin registry, provider
and preset migrations, Projects, Tasks, Goals, transactional compaction,
speech capability gating, shared modal accessibility, and static-route
containment. The server and Python checks use only the standard library.

For the clean-profile browser journey, keep the server running and pass its
printed loopback URL to the dependency-free Chrome/Chromium smoke:

```bash
node wasm/browser-smoke.mjs http://127.0.0.1:8080/
```

The smoke uses Node's standard library and Chrome DevTools Protocol directly.
It opens More > Chat Actions, creates a chat, verifies Model Presets and Skills
(including modal accessibility and focus restoration), uses the composer, and
requires two consecutive offline model -> Python tool -> model turns containing
`5050`. Both turns must settle without stale Pause/Nudge controls, page errors,
console errors, HTTP failures, or request failures.
