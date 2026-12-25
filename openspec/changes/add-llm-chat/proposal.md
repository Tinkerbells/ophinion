# Proposal

## Why

The daemon already owns a configurable LLM gateway (providers, routing, task queue, harness adapters such as `omp`) and the app shell already renders a chat workspace, but the two are not connected: chat submits nothing, the model catalog is empty, and the Models destination is a placeholder. [`docs/direction.md`](../../../docs/direction.md#the-essence) makes chat one of the entry points into the learning loop, and [`docs/direction.md`](../../../docs/direction.md#client-and-synchronization) requires thin clients over daemon-owned state; today a configured `omp` provider is unreachable from the chat UI.

## What Changes

- Authenticated runtime clients can list configured providers and their model catalogs, submit a bounded chat task through the daemon's configured routing, query its status and result, and cancel it. Caller grants remain enforced and provider tools remain off by default.
- The chat workspace becomes connected: the model picker is populated from enabled daemon providers, sending delivers the conversation history and the session's model selection to the daemon, the assistant reply is appended to the transcript, Stop cancels the active task, retry preserves the failed input and selection, and failures show safe public reasons without exposing secrets, paths or raw provider bodies.
- Chat transcripts and multi-turn context stay in app memory for the current session; no daemon chat-session store or history persistence is introduced.
- The Models destination becomes real: it shows daemon connection state, configured providers with status, diagnostics and model catalogs, lets the user test and refresh a provider, and supports adding, editing, enabling, disabling and removing built-in provider configurations (including `omp`) plus selecting the default route. Secrets stay write-only.
- The app uses one authenticated connection for shell models and chat where one is available: the desktop bridge in packaged desktop builds, and an explicit session-only endpoint and token in web/native builds.
- Pending OpenSpec changes `add-desktop-learning-connection` and `add-graph-editing-and-diagnostics` establish the shared connection provider; this change consumes that provider rather than opening another connection per destination.

## Capabilities

### New Capabilities

- `llm-chat`: Connected chat over daemon-configured LLM providers, including model catalog discovery, per-session model selection, message submission, replies, cancellation, retry, safe errors, and provider management in the Models destination.

### Modified Capabilities

- `llm-gateway`: Expose authorized task submission, status/result queries and cancellation to authenticated local runtime clients, in addition to existing plugins and internal callers.

## Impact

Affects the protocol and daemon runtime command surface, client LLM bindings, app shell model and workspace source, Models screen, tests and `docs/design.md`. No learning journal migration, plugin contract change, sync-engine change, or new dependency is required.

Out of scope: persisted chat sessions or history across reloads, token-by-token streaming in the transcript, tool use, MCP/browser configuration UI, permission prompts for tools, chat attachments sent to providers, automatic conversion of chat into concepts/questions, provider installation or interactive sign-in, offline chat, and multi-user chat.
