# Proposal

## Why

Chat sessions and transcripts currently live only in app memory, so restarting the app or daemon erases the entire sidebar history and every conversation. [`docs/direction.md`](../../../docs/direction.md#application-shell) includes session history in the v1 shell, and [`docs/direction.md`](../../../docs/direction.md#client-and-synchronization) makes the daemon the source of truth over WebSocket subscriptions. Paseo demonstrates the durable model this change needs: daemon-owned session records and append-only transcript history with bounded paged reads, live delivery, recovery, fork and delete. Ophinion needs the same persistence guarantees for chat without importing Paseo's provider-native resume, rewind, subagent or tool-timeline machinery.

## What Changes

- The daemon persists chat sessions and committed transcripts in its local data directory so the session list and conversations survive reloads, app restarts and daemon restarts.
- A session records its stable identifier, title, optional goal, per-session model and reasoning selection, last reported context usage and timestamps. A new session becomes durable when its first turn commits; a fork creates a durable session containing the validated source prefix.
- Chat turns commit atomically at a terminal boundary: a successful reply appends the learner message and authoritative assistant reply once; Stop after partial content appends the learner message and the stopped partial once; failed turns leave the transcript unchanged. One active turn per session is enforced by the daemon across connections and reloads, and daemon completion commits even if the requesting window closed.
- The daemon exposes bounded paged session-list and transcript reads plus ordered live updates over the existing sync contract. Missed updates recover through cursor catch-up or a fresh snapshot, older pages remain reachable, and oversized messages or pages are bounded with an explicit truncation marker.
- The sidebar and session workspace load persisted history on startup, update when another connection or a background task commits a turn, load older sessions or messages on demand, and expose session deletion with confirmation. Deletion is refused while a turn is active.
- Persisted chats exclude reasoning, unsent drafts, local attachment payloads and transient live stream buffers. A restored stopped partial remains visible with its stopped marker and stays excluded from later provider history.
- Provider removal keeps saved chat sessions; removing a provider only removes its configuration and secrets, and sessions whose selected model disappeared remain readable with an unavailable selection.

## Capabilities

### New Capabilities

- `chat-sessions`: daemon-owned durable chat session records and committed transcript history, terminal commit semantics, active-turn ownership, bounded paged sync and live updates, fork and delete, and storage/privacy guarantees.

### Modified Capabilities

- `llm-chat`: replaces the session-only transcript rule with persisted session history, per-session selection restoration, deterministic titles, terminal commit and Stop/failure semantics, fork and delete behavior, and saved-history behavior after provider removal. Drafts and local attachments remain window-only.
- `workspace-shell`: restores persisted session history on startup, reflects live and busy session state, loads older sessions and messages with stable reading anchors, shows safe loading/error states, and supports confirmed session deletion.

## Impact

Affects the LLM protocol schemas and sync resources, daemon session storage and LLM task/session coordination, client LLM stream bindings, the app workspace source and shell model, shared sidebar/transcript UI controls and copy, browser and daemon tests, and `docs/design.md`. It depends on `add-daemon-database` landing first and registers a `chat-sessions` schema module in the shared `daemon.db`; there is no previously persisted chat data to migrate. Provider configuration and secret storage stay unchanged.

Paseo at commit `64a9667510e356448b472657ece0254f2af563a1` is the behavioral reference for daemon-owned agent records, append-only timeline history, paged fetch and catch-up, durable fork checkpoints and delete semantics. Upstream paths and the adaptation boundary are recorded in `design.md`. No Paseo source is copied by this plan; if implementation adapts Paseo files, it MUST carry the Apache-2.0 modification header and add them to `THIRD_PARTY_NOTICES.md`.

Out of scope: persisting reasoning, drafts, attachments or transient live buffers; provider-native session handles and resume; session rewind, import, archive/unarchive, rename or title generation; tool-call, subagent or provider-switch timeline items; server-side search across unloaded history; multi-user sharing; offline sync or local-first transcript editing; plugin-owned sessions; and integrating chat sessions into the learning backup export.
