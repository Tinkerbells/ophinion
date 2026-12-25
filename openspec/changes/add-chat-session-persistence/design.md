# Design

## Context

See [proposal](proposal.md) for motivation. Today `ShellModel` owns sessions, transcripts and drafts only in app memory; `DaemonChatWorkspaceSource.listSessions()` returns an empty list and `loadSession()` rejects with `Chat sessions are kept in this window only.` (`apps/app/src/llm/chat-source.ts`). The daemon already persists provider configuration, provider catalog snapshots, secrets and LLM task records, and its sync layer already provides collections, streams, cursors, epochs, snapshots, gap recovery and paged stream reads. Prerequisite: `add-daemon-database` supplies the shared `daemon.db` contract (transactions, schema modules/migrations, pre-upgrade backups, private files and WAL recovery); this change registers a `chat-sessions` schema module instead of adding another bespoke file store.

Paseo at commit `64a9667510e356448b472657ece0254f2af563a1` is the behavioral reference. It persists agent records and append-only timeline rows in the daemon database, exposes paged timeline reads plus a live stream with authoritative catch-up, keeps fork checkpoints validated by the daemon, bounds item and page payloads, and deletes an agent's history with the record. Ophinion needs those properties for chat sessions, not Paseo's provider-native resume handles, rewind, provider switching, subagents, tool-call timeline or plugin card machinery. Once implemented, this change supersedes the session-only non-goal of `redesign-chat-workspace` and the session-only requirement in `llm-chat`.

## Goals / Non-Goals

**Goals:** daemon-owned durable chat session records and committed transcript; one active turn per session; atomic idempotent terminal commits; bounded paged reads with live sync and recovery; persisted per-session selection, title, goal and context usage; durable fork and delete; sidebar and transcript restoration with existing design-system primitives; no reasoning or local-only data persisted.

**Non-Goals:** provider-native session handles or resume; persisted reasoning; persisted drafts or attachment payloads; rewind, import, archive/unarchive, rename or generated titles; tool-call/subagent/provider-switch timeline rows; server-side full-text search across unloaded history; local-first offline editing or client-side transcript cache; multi-user authorization; learning-backup integration; plugin-owned sessions.

## Paseo references

All paths below were consulted read-only at Paseo commit `64a9667510e356448b472657ece0254f2af563a1`; no source was copied by this plan. If implementation adapts any Paseo file, it MUST carry the Apache-2.0 copyright and modification header and be listed under Paseo in `THIRD_PARTY_NOTICES.md`.

| Behavior adopted                                                           | Paseo reference                                                                                                                       | Ophinion adaptation                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon-owned session record with title, selection, timestamps and metadata | `packages/server/src/server/agent/agent-storage.ts`, `agent-storage-table.ts`, `docs/data-model.md` (§1 Agent Record)                 | Smaller chat session record; no cwd/workspace, labels, provider handles, modes, features, metrics or archive fields; original code.                  |
| Append-only per-session history with durable order and restart recovery    | `packages/server/src/server/agent/timeline/internal/sqlite-backend.ts`, `agent-timeline.ts`, `docs/timeline-sync.md` (§Owned history) | Tables in the shared daemon database (`chat_sessions`, `chat_turns`, `chat_messages`); no epoch retirement, rewind, provider import or child scopes. |
| Authoritative paged history plus live stream and snapshot catch-up         | `docs/timeline-sync.md` (§Gap recovery, §Resume behavior), `packages/server/src/server/agent/agent-timeline-store-types.ts`           | Reuse Ophinion `defineSyncStream`/`SyncDelivery` paging and cursor contracts; gap recovery resets to an authoritative tail page.                     |
| Durable fork anchored to a committed message                               | `docs/timeline-sync.md` (§Durable item anchors), `packages/server/src/server/agent/timeline-projection.ts`                            | Daemon validates the source message id and copies the committed prefix; no projection or provider tool lifecycle is copied.                          |
| Delete removes record and history; bounded payloads                        | `packages/server/src/server/agent/agent-storage-table.ts`, `docs/timeline-sync.md` (§Owned history, payload bounds)                   | Foreign-key cascade delete in one transaction; bound stored message and page bytes with explicit truncation markers.                                 |
| Client replica caches transcripts for cold reads                           | `docs/timeline-sync.md` (§Resume behavior), `docs/architecture.md`                                                                    | Not adopted in v1: chat sync partitions stay transient in the client; the local daemon remains the source and reload reads it.                       |

Paseo persists reasoning rows in its timeline; Ophinion deliberately does not (`docs/direction.md` privacy and `llm-chat` requirements). Paseo also stores provider session handles to resume external agent processes; Ophinion chat tasks remain stateless prompt-history tasks and need no provider handle.

## Decisions

### Daemon-owned session tables on the shared database

Register a `chat-sessions` schema module with the shared `daemon.db` layer instead of implementing a separate file format:

- `chat_sessions`: `id` primary key, `title`, optional `goal`, `model_id`, optional `reasoning_level`, optional `context_used_tokens`, `created_at`, `updated_at`, `last_activity_at` and `next_seq`; indexed for recent-activity listing `(last_activity_at DESC, id)`.
- `chat_turns`: `session_id` foreign key, `turn_id`, terminal `status` (`completed` or `stopped`), learner and assistant message ids, selection/context snapshot and `committed_at`, with a unique `(session_id, turn_id)` constraint for idempotent commit.
- `chat_messages`: `(session_id, seq)` primary key, stable `id`, foreign-key session, `turn_id`, `role`, bounded `text`, optional `status` (`stopped`), `created_at`; indexed by session descending `seq` for keyset tail/before pages. Foreign keys cascade when a session is deleted.
- A commit runs in one database write transaction: create/update the session row, insert the idempotent turn row, insert the learner and assistant/stopped messages with consecutive sequence numbers, and update activity/title/selection/context usage. Only after the transaction commits does the coordinator publish live sync updates; a crash before commit leaves the previous transcript intact, and a missed publish is recovered from the committed snapshot.
- Fork copies the source session metadata and the committed message prefix into a new session id inside one transaction; source rows are untouched. Delete checks for active turns and deletes the session row, cascading turns/messages in one transaction.
- The shared layer supplies schema versioning/migrations, pre-upgrade backup, private `0700`/`0600` files, WAL crash recovery and rollback on throw. The chat schema adds only bounded row/paging queries and indexes; no JSONL journal, checksum, index-rebuild or tombstone code is duplicated here.
- Store tests cover idempotent turn uniqueness, cascade delete, fork atomicity, ordered paging, trims/truncation, rollback on failed commit, restart reopen, migration from schema version 1 to a later additive version and safe errors for malformed rows; database-layer tests cover crashes, permissions and too-new refusal.

### Session records and identifiers

A session summary carries a stable opaque identifier, title, optional goal, model and reasoning selection, last reported context usage, `createdAt`, `updatedAt`, `lastActivityAt`, `busy` and paged metadata. The client proposes the identifier for a new local session (validated bounded opaque id, unique) so the route remains stable through first commit; the daemon accepts it only when creating the session and rejects collisions with a safe conflict reason. A source that does not support persistence keeps the current local-only behavior and tests.

A new session stays in `ShellModel` as a local session until its first turn commits. The daemon creates the durable record inside that commit, so failed or empty sessions never appear as saved history. After commit the client replaces the local placeholder with the authoritative summary under the same id.

Title assignment is deterministic and bounded: when the first learner message creates a session without an explicit title, normalize whitespace and use a bounded prefix of that message (falling back to `New session`); a fork uses `Branch of <bounded source title>`. Title generation through an LLM and rename are out of scope.

Selection changes for an existing session are persisted through a session update command; a new session's selection is stored on first commit. Context usage is updated from the last successful reply when the task reports usage. A restored selection pointing at a missing or disabled model remains stored and visible, and the existing unavailable-model behavior blocks sending until another usable model is chosen.

### Daemon session coordinator and task commit lifecycle

Add a `ChatSessionCoordinator` in the daemon LLM layer that owns session operations and maps chat tasks to committed turns; generic non-chat tasks keep their current shape.

- A chat task request carries optional chat metadata: `sessionId`, `turnId`, learner message id/text and selection. The daemon validates the session/route, rejects an invalid or busy session, and builds the provider conversation messages from the persisted transcript plus the new learner message. The transcript source excludes stopped partials and reasoning, applies the existing task message count and length bounds, and never trusts client-supplied history for a persisted session.
- Active-turn detection reads persisted task records for chat tasks with the same `sessionId` whose status is non-terminal (`queued`, `running`, `awaiting_permission`). This survives daemon restart without a second active-turn table, and returns a safe busy reason to another connection or window. Generic task records remain unchanged apart from the optional chat metadata.
- Successful terminal outcome commits one `turn_committed` record containing the learner message and authoritative assistant text once, keyed by `turnId`; duplicate completion/retry returns the existing commit. Failed, timed-out or daemon-shutdown terminal outcomes commit nothing.
- Explicit learner Stop uses a chat-stop operation that cancels the active task and captures the latest accumulated assistant text before the transient content buffer is released. If cancellation wins and any assistant text arrived, the daemon commits one stopped turn atomically (learner message plus assistant text with `status: stopped`); if the task already succeeded, the success commit wins. Stop before any assistant content commits nothing, preserving the current no-fabricated-reply rule. Shutdown cancellation is not a learner Stop and never creates a stopped turn.
- The terminal commit occurs in the daemon regardless of whether the requesting connection is still open. The client still receives live deltas through the existing `llm.taskContent` stream; after commit the authoritative transcript stream and task response carry the committed message ids so the shell replaces its transient pending/streaming message rather than appending a duplicate.

Prior history for later turns comes from the persisted transcript at submit time, not from a client cache; a reloaded or second connection therefore gets identical multi-turn context. A new local session with no persisted messages sends only its new learner message.

### Protocol surfaces and sync delivery

Reuse the existing sync resource framework and cursor/page contract instead of a new runtime message family:

- `llm.chatSessions` is a paged sync stream whose snapshot contains a bounded page of session summaries plus page metadata, and whose live events upsert or remove one summary. Reads support `tail` and `before` pages, bounded limits (default 50, max 100), and return a fresh snapshot when a cursor is stale, missing or from another epoch. Ordering is `lastActivityAt desc, id`; committing a turn or updating a session moves it to the top.
- `llm.chatTranscript` is a paged sync stream keyed by session id. Its snapshot contains a bounded page of committed messages plus `hasOlder`, and live events append committed messages for that session. Reads support `tail` and `before` pages with a message limit (default 100, max 200) and a byte bound (1 MiB); a single oversized message is stored and returned bounded to 256 KiB of UTF-8 text with an explicit `[truncated]` marker so one page always fits. Gap catch-up resets to an authoritative tail snapshot; older pages are fetched explicitly afterward, mirroring Paseo's reset-tail recovery without retaining unbounded delta history.
- Chat transcript and session streams stay in memory on the client (marked transient in the sync registry), so reload never presents a stale local transcript as saved. Provider-catalog persistence remains separate.
- Commands use the existing LLM command surface (the same authenticated `llm.settings.request` path that already carries task submit/cancel): chat turn submit/stop with chat metadata, session selection update, fork and delete. Each mutating command validates bounded ids and payloads, uses existing error envelopes and safe public messages, and publishes sync updates only after durable storage succeeds. The daemon derives caller identity from the connection as today; single local user policy remains unchanged.
- Protocol schemas/types cover valid, missing and malformed session/transcript payloads, page bounds, live events, fork/delete replies and truncation markers. Round-trip and malformed tests accompany each resource.

A separate collection plus per-session message collection was rejected: it would load unbounded transcripts into a collection snapshot and make paging/recovery inconsistent with existing stream semantics. Persisting each stream delta in the task-content style was rejected: committed transcripts are durable authoritative history, not ephemeral live content, and the transcript store supplies snapshots.

### Client bindings, workspace source and shell state

Extend the existing seams instead of replacing them:

- Add transient client bindings for the two chat streams in `packages/client/src/llm/`, following the existing task-content binding/reducer pattern: snapshot replace, page prepend/append with deduplication, live upsert/append, cursor gap reset, malformed frame rejection and dispose.
- Extend `WorkspaceSource` with optional persistent-history operations (paged session list, paged session load/older messages, session list/transcript subscription, selection update, fork and delete). `UnavailableWorkspaceSource` and fake in-memory sources keep their current behavior; `DaemonChatWorkspaceSource` implements the operations over the new sync bindings and chat commands.
- `ShellModel` keeps local unsaved sessions and their drafts, merges daemon summaries by id, applies live list/transcript updates, tracks independent loading/error/end states for older session and message pages, and preserves existing session switching, draft ownership, Stop/retry, streaming reconciliation and route behavior. A committed turn from any connection updates an open transcript by authoritative message id; a stopped commit marks the partial stopped and excludes it from `historyForSend`; a failed turn still restores the draft and removes the unconfirmed partial.
- Fork validates the selected committed message through the daemon and opens the returned persisted session; a missing message or failed request shows a safe error and leaves the source session active. Delete is invoked only after confirmation, removes the row on daemon success, refuses busy sessions with a safe reason and routes an active deleted session to the workspace home. When the old route is revisited it uses the existing missing-session state.
- `WorkspaceSession`/`WorkspaceReply` gain the minimal authoritative fields needed for restored pages, committed turn ids/status and session summary/title/selection/context usage; existing streaming tests and in-memory sources remain compatible.

### Shared UI behavior

Follow `.agents/skills/cross-platform-design-system/SKILL.md`; compose shared primitives and semantic tokens only, with no raw controls or palette colors in screens:

- Sidebar (`ShellSidebar`/`SidebarModel`): add an older-session `Button` (`variant="outline"`, `size="sm"`, busy/disabled state) and a compact trailing `IconButton` labelled `Delete <title>` with a `Trash2` icon; use `PressHighlight` for row selection and `AdaptiveModalSheet` for delete confirmation with `Button` actions and an `Alert` for safe failure. Deletion reveals on hover/focus for pointer density and stays visible at touch density; all touch targets are at least 44 units, pointer targets follow the shared control metrics.
- Transcript (`SessionWorkspace`/`TranscriptMessage`): render a `Load older messages` `Button` at the top when older pages exist with `LoadingState`/`Alert` states and retry; use the existing reading-anchor row layout to keep the visible message anchored when older messages prepend. Live appends follow only near-bottom as today; restored rows use existing memoized message rendering and stopped badge, without a reasoning block because reasoning is absent.
- Copy: update the Models remove-provider confirmation to say saved chat transcripts remain, and remove stale `session-only` / `in this window` wording from empty, failure and provider-removal copy. Use semantic tokens `sidebar`, `surface0`, `surface1`, `border`, `foreground`, `foregroundMuted`, `accent` and `danger` where the design system exposes it; spacing and sizing come from `Stack`/`Inline`/layout metrics. Behavior is identical on compact and wide layouts; touch/pointer differences come from providers, not `Platform.OS` checks.
- No new StoryLite-only design files; extend existing `Shell.stories.tsx`, `Streaming.stories.tsx` or add focused stories for restored history, paging and delete confirmation using existing patterns.

## Risks / Trade-offs

- **Session tables grow without bound per session** → deletion cascades the session, turn and message rows; message text and page deliveries are bounded; per-session message count is not capped to preserve history, so storage growth follows real chat use and is covered by deletion and the shared database backup/upgrade guidance.
- **Crash between commit and live publish** → the SQLite transaction commits turn and messages atomically or rolls back; a missed live update becomes visible through the next snapshot/catch-up, and an incomplete transaction invents no turn.
- **Stopped partial race with successful completion** → the daemon serializes cancel/terminal handling per task and commits whichever terminal outcome wins first; idempotent `turnId` commit prevents two turns for one request.
- **Two clients on one session** → daemon-side active-turn detection rejects concurrent submits; live transcript subscribers converge through the transcript stream and snapshot reset. Live token streaming remains owned by the submitting connection.
- **Paging UI changes scroll behavior** → prepend through the existing reading anchor and test both near-bottom and scrolled-up reading; older-page failure keeps loaded messages and retries idempotently.
- **Provider removal copy and old session-only tests** → update assertions and copy alongside the behavior; in-memory test sources stay supported, and daemon-backed acceptance proves reload/fork/delete persistence. Existing uncommitted user UI work must be preserved when applying this change.
- **No client-side transcript cache** → a disconnected client shows history unavailable instead of stale saved history; this matches offline-out-of-v1 and avoids a second persistence contract. A future offline capability can add a replica cache without changing the daemon source of truth.
