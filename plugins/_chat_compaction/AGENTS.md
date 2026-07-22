# Chat Compaction Plugin

## Purpose

- Own the chat-compaction action, shared-modal content, browser transaction, and focused evidence harness.
- Preserve the Docker-backed API path while adding a browser-native WebAssembly path.

## Ownership

- `extensions/webui/chat-input-bottom-actions-start/` owns the composer action.
- `webui/` owns modal state and shared-modal content.
- `wasm/runtime.js` owns validation, journaling, compaction, rollback, and reload recovery.
- `wasm/browser-api.js` owns the injected browser history and summarizer seam.
- `wasm/harness.*` and `wasm/test_*.mjs` own focused verification only.

## Local Contracts

- Preserve leading system messages and replace the remaining conversation span with exactly one assistant summary.
- Write and validate a checksummed UTF-8 backup before mutation, including histories containing lone surrogates.
- Never overwrite valid newer history. Re-check the source immediately before mutation and preserve conflicts during recovery.
- Reject malformed roles or tool ordering, unsafe object keys, credential-like data, oversized histories, and oversized summaries.
- Use the shared `openModal()` stack and `data-modal-footer`; do not create a plugin-local overlay.
- Load presets through the imported `_model_config` store. Never read provider secrets into the compaction journal.
- Keep cross-plugin registry, capability, chat-worker serialization, and prompt-cache invalidation changes outside this subtree for integration.

## Work Guidance

- Inject storage, history, summarizer, abort, and phase hooks so failures remain deterministic and testable.
- A browser binding must serialize normal user or agent history writes with compaction, or provide compare-and-swap semantics around the final source check and replacement.
- Keep evidence harness behavior aligned with the actual modal's loading, unavailable, confirmation, progress, success, rollback, conflict, and recovery states.

## Verification

- Run `node --test plugins/_chat_compaction/wasm/test_runtime.mjs plugins/_chat_compaction/wasm/test_webui_contract.mjs`.
- Run `node --check` for browser modules changed in this plugin.
- Render desktop dark and 390px mobile light states; verify zero console errors or warnings, no horizontal overflow, keyboard focus containment, Escape behavior, cancellation, and journal cleanup.

## Child DOX Index

- None.
