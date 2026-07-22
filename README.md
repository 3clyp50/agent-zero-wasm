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
and browser-safe plugin/extension assets on the same origin. Keep the default
`mock://agent-zero` endpoint and send any message for an offline smoke test:
the agent will call `run_python` inside WASM and return the result.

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
| OpenAI-compatible agent/tool loop | Docker and host filesystem access |
| Persistent Python WASM session | Subprocesses, shell, and native binaries |
| Persistent browser workspace | Raw sockets and inbound servers |
| Text file read/write/list tools and chat attachments | Linux desktop and container browser |
| Browser-permitted HTTP fetch | Native-dependency plugins and MCP servers |

This is a separate runtime target, not transparent parity with the Docker
image. Browser security and provider CORS remain the outer sandbox.

## Check

```bash
python -m unittest wasm.test_agent wasm.test_serve
node --test wasm/test_bridge.mjs wasm/test_provider_worker.mjs wasm/test_surfaces.mjs
```

The check exercises a complete model -> tool -> model turn, multipart chat
attachments, private runtime transport, executable-output filtering, secret
non-persistence, and workspace path containment, plus WebUI rendering and
static-route containment, using only the Python standard library.
