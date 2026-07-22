# Agent Zero WASM parity ledger

This ledger tracks functional and visual parity between the browser-hosted
WebAssembly edition and the current Agent Zero WebUI. Parity means that a
control both looks familiar and performs a truthful browser-native operation;
dead controls and cosmetic-only copies do not count.

## Status

- [ ] Not started
- [~] In progress
- [x] Verified
- [!] Blocked by a documented browser/platform boundary

## Non-negotiable contracts

- [x] Run without Docker, a host Python service, or a package build step.
- [x] Keep provider credentials only in the isolated provider Worker's memory.
- [x] Treat Pyodide output as untrusted and validate it in the main browser realm.
- [x] Preserve core-plugin ownership in the WASM architecture. Crucial features
  stay under their plugin (`plugins/<name>/wasm/` plus `webui/`) and load through
  a fixed allowlist; do not flatten model configuration, memory, skills, or
  commands into an unrelated generic core module.
- [x] Port browser-valid plugin behavior. Hide a feature only when a browser
  limitation is real and recorded here with its replacement or boundary.
- [x] Keep upstream WebUI markup and styling shared wherever its runtime contract
  can be satisfied; avoid a second imitation UI.

## Existing baseline

- [x] Production Agent Zero WebUI served from a loopback-only standard-library server.
- [x] Pyodide agent and Python tool execution in a dedicated Worker.
- [x] IndexedDB-backed chats and `/workspace` files.
- [x] File and folder attachments, drag/drop, and pasted files reach the WASM runtime.
- [x] Browser-safe static plugin and extension assets are served without exposing
  backend Python source.
- [x] Offline model -> Python tool -> model smoke flow.
- [x] Host-runnable Python and Node security/transport checks.
- [x] Initial desktop and mobile production-WebUI smoke checks.

## P0 — parity evidence harness

- [~] Capture current Agent Zero and WASM reference screenshots at the same states:
  - [~] Desktop 1440 x 900: welcome, active chat, and composer menu are captured; a same-run canonical comparison remains blocked because Agent Zero was unavailable at `localhost:32080`.
  - [x] Desktop 1440 x 900: expanded header and More dropdown are captured; Restart is correctly absent.
  - [x] Desktop 1440 x 900: model summary, preset picker, full model settings, and API keys are captured.
  - [x] Mobile 390 x 844: welcome, composer menu, header, provider, and Skills flows are captured without clipping or horizontal overflow.
  - [x] Light and dark themes are captured for composer, header, provider, and Skills surfaces.
- [~] Record console errors, failed requests, keyboard order, accessible names, and
  computed visibility beside every screenshot set. The fresh 12-state WASM matrix
  records zero console errors/warnings, zero failed assets, and no horizontal
  overflow; the same-run Agent Zero half remains unavailable at `localhost:32080`.
- [x] Keep temporary swarm evidence outside tracked source; commit only canonical
  parity baselines selected by the final integrator.
- [x] Keep a repeatable, dependency-free clean-profile browser smoke that exercises the header/More menu, Model Presets, Skills, composer, and two consecutive offline Python turns.

## P0 — chat composer

### Composer shell and input

- [~] Match Agent Zero dimensions, spacing, borders, typography, focus treatment,
  auto-resize, expanded-input flow, send/stop states, and disabled states. The fresh
  WASM matrix passes; same-run upstream comparison remains blocked at `localhost:32080`.
- [x] Match keyboard behavior: Enter, Shift+Enter, Escape, focus restoration, and
  submission while attachments are present.
- [x] Verify drag/drop overlay, paste upload, multiple files, folder paths, preview,
  removal, duplicate names, empty files, and upload-size failures.
- [x] Preserve mobile safe-area spacing and keep the input/actions reachable when
  the virtual keyboard reduces the viewport.

### Plus menu

- [x] Attach files.
- [x] Attach folder with relative paths intact.
- [x] Clear Chat with the standard confirmation flow.
- [x] Port History inspection to browser-persisted chat snapshots.
- [x] Port Context inspection to the actual prompt/tool context used by Pyodide.
- [x] Port MCP Servers only after a browser-safe MCP transport exists; until then,
  retain an explicit documented boundary rather than a non-functional control.

### Bottom actions under the composer

- [x] Port Pause/Resume to the active WASM turn with deterministic state recovery.
- [x] Port Nudge to the active turn and preserve Agent Zero message ordering.
- [x] Load `chat-input-bottom-actions-start/end` plugin extensions from the fixed
  WASM plugin allowlist.
- [x] Port `_commands` slash-command discovery, filtering, insertion, and execution.
- [x] Assess `_whisper_stt`; use a browser-native capture/transcription path when
  available and expose honest capability/error states otherwise.
- [~] Verify wrapping, icon/label breakpoints, hover/focus/pressed states, and touch
  targets against Agent Zero screenshots. Fresh WASM desktop/mobile captures pass;
  same-run upstream comparison remains blocked at `localhost:32080`.

### Composer acceptance

- [x] Every visible action has a functional or explicit capability-boundary check.
- [~] Desktop and mobile WASM screenshots pass layout and hierarchy review; a fresh
  same-run upstream reference is unavailable at `localhost:32080`.
- [x] No console error, failed asset request, stale attachment URL, or secret storage in the clean-profile acceptance journey.

## P0 — header actions under the logo and More dropdown

### Header toolbar

- [~] Match collapsed, hover-expanded, focus-expanded, pinned-sidebar, and mobile-open
  states. Fresh WASM desktop/mobile states pass; same-run upstream comparison remains
  blocked at `localhost:32080`.
- [x] Verify logo, Sidebar toggle, Dashboard, Plugins, Settings, and More controls.
- [x] Port the Plugins surface as a WASM capability/port registry rather than showing
  the host-plugin manager.
- [x] Keep tooltip, accessible name, focus order, pressed/expanded state, and pointer
  behavior equivalent to Agent Zero.

### More dropdown

- [~] Match placement, width, scrolling, separators, icons, hover/focus states, and
  viewport collision handling. Fresh WASM desktop/mobile states pass without clipping;
  same-run upstream comparison remains blocked at `localhost:32080`.
- [x] Dashboard.
- [x] Projects backed by browser storage and project-scoped configuration.
- [x] Files backed by `/workspace`.
- [!] Remote Control requires an inbound host service; document this boundary unless
  a secure browser-native equivalent is designed.
- [x] Space Agent external link with safe new-tab flags.
- [x] Tasks using a browser-local scheduler with explicit background-execution limits.
- [x] Settings routed to the WASM settings surface.
- [x] Chat Actions accordion: New, Load, Save, and Clear Chat.
- [!] Independent Worker restart is not advertised by this runtime; the control is hidden
  and a normal page reload reconstructs Workers from persisted browser state. Logout is
  omitted because there is no authentication session.
- [x] Load `sidebar-quick-actions-*` extension points through the fixed plugin allowlist.

### Header acceptance

- [x] All browser-valid reference actions are present and functional.
- [x] Unavailable host-only actions are absent or explicitly explained, never inert.
- [~] The fresh 12-state desktop/mobile, light/dark WASM matrix passes judge review;
  same-run upstream comparison remains blocked at `localhost:32080`.
- [x] Dropdown remains keyboard-operable and is not clipped by the sidebar or viewport.

## P0 — providers, presets, models, and advanced configuration

### `_model_config` WASM port

- [x] Keep the port owned by `plugins/_model_config`.
- [x] Port the provider catalog and metadata from Agent Zero's merged provider configs.
- [x] Port global preset list, create, duplicate, rename, edit, select, and delete flows.
- [x] Port chat, utility, embedding, and browser model sections when their consumers
  exist; clearly mark sections awaiting a consumer rather than silently discarding them.
- [x] Port provider selection, model search/list, manual model entry, and model refresh.
- [x] Port provider-specific model fields and advanced configuration, including
  endpoint/base URL, context window, temperature, vision, rate/size limits, and extra
  request parameters that the active provider contract supports.
- [x] Port reset/default behavior and validation/error notifications.
- [x] Persist non-secret configuration in browser storage with a versioned migration.
- [x] Keep API keys ephemeral in the provider Worker; support multiple configured
  providers without writing raw keys to localStorage, IndexedDB, logs, URLs, or Pyodide.
- [x] Preserve HTTPS/key validation, endpoint credential rejection, CORS diagnostics,
  request budgets, and provider-response redaction.

### Related core-plugin ports

- [x] `_onboarding`: provider selection and first successful model setup.
- [!] `_oauth`: browser-safe OAuth/PKCE providers only; no secret-bearing local proxy
  assumptions and no token exposure to Pyodide or the main page.
- [x] `_skills`: browser-stored skill discovery, enable/disable state, and prompt injection.
- [x] `_memory`: browser-stored recall, import, search, and dashboard with bounded data.
- [x] `_commands`: composer slash commands and plugin-owned command sources.
- [x] `_goal`: one per-chat store drives the strip, command, prompt, model tool, transfer,
  and bounded continuation loop.
- [x] `_chat_compaction`: selected-model summarization and history replacement run as a
  verified journaled transaction under the shared per-chat mutation lock.
- [x] `_whisper_stt`: native browser speech recognition is capability-gated and delivers
  transcripts through the real composer draft/send path.

### Provider acceptance

- [~] Provider and preset screens pass the fresh WASM desktop/mobile visual hierarchy
  review; same-run upstream comparison remains blocked at `localhost:32080`.
- [x] A user can choose a provider, choose or enter a model, configure advanced fields,
  save a preset, activate it, reload, and complete a real model turn.
- [x] Switching providers reconfigures the isolated Worker without leaking the prior key.
- [x] Offline mock remains a first-class zero-key preset for deterministic testing.
- [x] Automated checks cover catalog normalization, migrations, presets, model search,
  endpoint validation, ephemeral secrets, and malformed provider responses.

## P0 — Skills

### `_skills` WASM port

- [x] Keep the port owned by `plugins/_skills`.
- [x] Discover bundled skills from a fixed repository-shipped manifest and user skills
  from a namespaced browser store; never scan or expose arbitrary host paths.
- [~] Match Agent Zero's Skills settings list, active/hidden state, detail view, search,
  import flow, and responsive desktop/mobile layout. The four-state WASM matrix passes;
  same-run upstream comparison remains blocked at `localhost:32080`.
- [x] Persist enable/disable state and imported browser skills with a versioned migration.
- [x] Inject active skill instructions into the actual Pyodide agent prompt in stable
  order, with explicit source boundaries and bounded content size.
- [x] Support browser-safe skill assets and references through fixed allowlisted URLs.
- [x] Validate imported names, paths, metadata, size, and content before persistence;
  imported skills must never gain DOM execution or provider-secret access.
- [x] Surface catalog, parsing, import, mutation, and document errors through the standard notification system.

### Skills acceptance

- [x] A user can browse, search, inspect, enable, disable, import, reload, and remove a
  browser skill, and the next model turn demonstrably receives the active instructions.
- [x] Bundled and imported skills remain namespaced and deterministic after reload.
- [x] Desktop/mobile and light/dark WASM screenshots pass visual and accessibility
  review, including contextual control names, 44 px checkbox targets, inert modal
  background, truthful Skills title, and opener focus restoration.
- [x] Automated checks cover manifest validation, import limits, persistence migration,
  prompt injection ordering, disabled-skill exclusion, and malicious content.

## P1 — plugin-port runtime

- [x] Define the smallest fixed WASM plugin manifest: identity, version, capabilities,
  WebUI extension points, Python modules, persisted stores, and API handlers.
- [x] Load only repository-shipped allowlisted ports; never execute paths returned by
  Pyodide or arbitrary installed content in the main page.
- [x] Give each port a namespaced browser store and migration version.
- [x] Give each port an explicit capability declaration consumed by shared WebUI gates.
- [x] Preserve plugin extension ordering and settings-section ownership.
- [x] Add failure isolation so one port cannot prevent chat startup.
- [x] Document unsupported native plugin primitives: subprocesses, raw sockets, host
  filesystem, inbound servers, and native binaries.

## P1 — regression and release gates

- [x] Python unit checks pass: 24/24 on 2026-07-22.
- [x] Node transport/security checks pass: 227/227 on 2026-07-22.
- [x] Browser parity smoke passes in Chromium at desktop and mobile viewports.
- [x] No uncaught console errors or unexpected failed requests in the clean-profile smoke.
- [x] Traversal tests prove plugin routes cannot expose non-allowlisted source.
- [x] Adversarial tests prove API keys never reach Pyodide, DOM, browser persistence,
  screenshots, console logs, or exported chats.
- [x] Reload/restart tests preserve non-secret state and recover interrupted turns.
- [x] README capability table and run instructions match the shipped behavior.
- [x] Public repository secret scan and tracked-size audit pass for this milestone; GitHub alert #1 was verified resolved as a false positive.

## Swarm execution board

Managers own disjoint paths; workers investigate or implement microtasks only inside
their manager's boundary. Judges are read-only until they publish findings. The
`merge-artist` works last and is the only swarm role allowed to reconcile boundaries.

The execution environment permits four physical agent threads and continues counting
completed child records. The 52 roles below therefore run as separately briefed,
independently evidenced fresh turns through the available manager/worker threads; each
logical role keeps its own report and screenshot directory.

- [x] Composer manager — `webui/components/chat/**`; 8 worker reports complete.
- [x] Header manager — `webui/components/sidebar/**`; 8 worker reports complete.
- [x] Provider manager — `plugins/_model_config/**`, `_onboarding/**`, `_oauth/**`; 8 worker reports complete.
- [x] Plugin-runtime manager — `wasm/**` and `plugins/*/wasm/**`; 8 worker reports complete.
- [x] Visual/QA manager — tests and screenshot evidence only; 8 worker reports complete.
- [x] Six judges — visual parity, behavior, plugin architecture, security, accessibility,
  and regression/release review.
- [x] `merge-artist` — integrate judged work, resolve contracts, run final checks, and
  update this ledger with evidence.

## Definition of this milestone

- [~] The three requested surfaces pass the fresh WASM desktop/mobile visual matrix;
  same-run Agent Zero comparison remains blocked at `localhost:32080`.
- [x] Their visible browser-valid actions work end to end.
- [~] Provider presets and advanced model configuration are practical with the offline and local CORS acceptance providers; external-provider CORS coverage remains environment-dependent.
- [x] Crucial functionality is implemented as named core-plugin ports, not disguised
  as unrelated WASM core code.
- [x] Docker remains unnecessary for running, testing, and using the standalone edition.

## Current merge evidence — 2026-07-22

- Clean Chrome activation held one selected chat, one goal root, and a responsive
  composer while renderer memory remained bounded (about 265 MB instead of the
  former multi-gigabyte runaway). A complete model -> `run_python` -> model turn
  returned `5050`.
- The runaway was an event cycle: a goal `get` published `goal:changed`, whose
  listener issued another `get`. Goal reads now emit no mutation event; mutations
  still emit exactly one, with a regression check in `wasm/test_bridge.mjs`.
- Model Presets was exercised through select, edit, save, reload, and a subsequent
  UI turn. The isolated-provider regression switches configurations and proves the
  previous credential cannot survive or reappear.
- Skills was exercised through browse, search, detail, enable/disable, import,
  reload, hide/show, remove, and next-turn injection. A local CORS capture provider
  observed the bundled and uniquely marked imported skill as real system messages.
- Final mechanical gates: 24 Python tests, 227 Node tests, 670 JavaScript/module
  syntax parses, 5 WASM Python syntax parses, and `git diff --check` all pass.
- A clean-profile browser journey now opens the contextual Skills dialog, proves the
  background inert, restores focus to the composer opener, and completes two
  consecutive offline Python turns. Both settle at `Waiting for input` with Pause
  and Nudge hidden; the former stale-Pause contradiction is covered by regression.
- The fresh 12-state WASM matrix (composer, header, and provider across desktop/mobile
  and light/dark) passes with zero horizontal overflow, console errors, warnings, or
  failed assets. Four additional Skills states pass; the canonical live Agent Zero
  target was unavailable at `localhost:32080`, so no same-run pixel claim is made.
- High-confidence credential patterns are absent. GitHub secret-scanning alert #1
  (`HashiCorp Vault Service Token`, detected in the vendored Transformers bundle)
  is resolved as `false_positive`; no real token exists in the bundle.
- The non-ignored candidate tree is 1,072 files / 19,567,102 bytes (18.66 MiB).
  Temporary screenshots remain ignored and are not part of the publish payload.
- The remaining open work is deliberately visual: a canonical same-run Agent Zero
  comparison once the upstream target is available at `localhost:32080`.
