# Proposal

## Why

Chat currently waits for a task to reach a terminal state before showing the assistant reply, and providers never expose reasoning: a long turn looks frozen, the learner cannot read while the model works, and Stop can only discard everything. [`docs/direction.md`](../../../docs/direction.md#application-shell) makes the chat transcript a working surface where reasoning selection belongs, and [`docs/direction.md`](../../../docs/direction.md#client-and-synchronization) requires clients to receive daemon state as a stream over subscriptions. Paseo demonstrates the honest end-to-end path this change needs: provider deltas, daemon coalescing, ordered timeline events with recovery, and a collapsible reasoning row.

## What Changes

- A running task exposes its live content to its authorized owner: ordered incremental assistant text and, when the provider actually supplies displayable reasoning, reasoning chunks. Subscribing late returns the content produced so far, missed updates recover without gaps, and the terminal task result remains authoritative.
- Provider configurations report whether their stream carries incremental assistant text and displayable reasoning. HTTP model providers stream text and reasoning deltas from their native streams; harness providers forward incremental text from events they already receive and expose reasoning only where the harness stream carries displayable reasoning. Providers without a delta stream keep final-only replies.
- Chat renders the assistant reply incrementally while the task is active and falls back to the final-only reply when streaming is unavailable. No synthetic typing animates text that has not arrived; presentation may smooth real deltas.
- Reasoning appears in a separate collapsible block inside the assistant turn, with an active state while it streams and a completed state afterward. Reasoning MUST NOT be mixed into the answer text, copied reply, or later conversation history sent to providers.
- Stop cancels the task and keeps any already-shown partial reply visible as stopped; late deltas and terminal results from cancelled or superseded tasks are ignored.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `llm-gateway`: provider streaming and displayable-reasoning capabilities, plus incremental task content observation with recovery, attempt reset, bounds and terminal reconciliation alongside the existing metadata-only task outcomes.
- `llm-chat`: incremental assistant replies, expandable reasoning blocks, updated Stop/retry semantics for partial replies, and streaming state recovery in the chat workspace.

## Impact

Affects the LLM protocol schemas and sync stream descriptors, daemon provider adapters (`anthropic`, `openai-compatible`, `ollama`, `claude-code`, `codex`, `omp`, `pi`, `acp`), task execution and gateway event delivery, client LLM task bindings, the app workspace source and shell model, shared UI transcript and disclosure primitives, browser acceptance tests, and `docs/design.md`. Task records and durable storage keep their current shape; reasoning is not persisted. No new dependency or storage migration is required.

Paseo v0.22.4 at commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` is the reference for the streaming pipeline, timeline recovery and reasoning presentation; T3 Code at commit `1e2962687c1678f2420d5acef51ef8e8b7d38d54` is the UI/UX reference for thinking rows, streaming assistant rows, follow behavior and chunk transitions. Upstream paths and provenance rules are listed in `design.md`; adapted Paseo files MUST carry the Apache-2.0 notice and adapted T3 Code files the MIT notice, both recorded in `THIRD_PARTY_NOTICES.md`.

Out of scope: persisted chat sessions or transcripts across reloads, persisted reasoning, reasoning display for providers that do not expose displayable reasoning, token-level streaming for harnesses whose CLI protocol emits only completed items (for example `codex exec --json`), synthetic typing of completed replies, tool-use or permission UI, provider installation or sign-in, plugin contract changes, offline mode, and multi-user stream sharing.
