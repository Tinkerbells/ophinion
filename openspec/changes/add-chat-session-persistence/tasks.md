# Tasks

## 1. Protocol contract and durable session store

- [x] 1.1 Add additive LLM protocol schemas, types and sync resource descriptors for paged chat session summaries, paged committed transcript messages, transcript/session live events, truncation markers and chat session commands (selection update, fork, delete, chat turn submit/stop metadata); long responses and malformed payloads must fail closed. Verify protocol contract/schema round-trip, malformed, page-bound and existing-provider/task compatibility tests pass with `pnpm exec vitest run packages/protocol/src/llm` and `pnpm run typecheck`.
- [x] 1.2 After `add-daemon-database` lands, add the `chat-sessions` schema module on the shared `daemon.db`: `chat_sessions`, `chat_turns` and `chat_messages` tables, foreign-key cascade, unique `(session_id, turn_id)` idempotency, recent-activity and transcript-sequence indexes and ordered migrations. Verify daemon database-module tests cover fresh migration, reopen, additive upgrade, idempotent turn uniqueness, cascade delete, fork atomicity, transaction rollback on failed commit and restart restore.
- [x] 1.3 Implement bounded transcript/message storage and keyset paging queries in the session store (session list ordered by recent activity, latest/older transcript pages, message and page truncation markers bound before storage). Verify unit tests cover ordering changes, paging completeness without duplicates, oversized message/page bounds, malformed-row safe errors and restart reopen.
- [x] 1.4 Update `docs/design.md` data/storage and reliability/upgrade wording for the shared `daemon.db` chat schema and its backup/permissions boundary; verify documentation matches `design.md` and Prettier check passes.

## 2. Daemon chat session coordination and sync delivery

- [x] 2.1 Implement daemon chat session operations for metadata, deterministic first-message title, branch title, selection/goal/context-usage updates, validated fork at a committed message and busy-safe delete. Verify unit tests cover title bounds, restored metadata, fork copy/unknown-message rejection, delete idempotency and safe errors.
- [x] 2.2 Wire chat task submission, Stop and terminal outcomes to the session coordinator: daemon-built bounded history from committed messages (excluding stopped partials and reasoning), daemon-side one-active-turn enforcement across connections and restart, idempotent success commit, stopped-partial commit only for explicit learner Stop, failed/shutdown outcomes committing nothing, and commit while the requesting client is gone. Verify daemon unit/integration tests cover success, busy, duplicate completion, Stop with/without content, success-vs-stop race, failure, shutdown and restart recovery.
- [x] 2.3 Register `llm.chatSessions` and `llm.chatTranscript` paged sync streams plus the chat session command handlers with connection-derived authorization, bounded frames, live updates, cursor catch-up/tail reset and removal events. Verify daemon runtime sync integration tests cover snapshot/tail/before pages, live append/upsert/remove, gap catch-up, malformed args, unauthorized access and release on disconnect/shutdown.
- [x] 2.4 Update `docs/design.md` daemon/sync narrative for daemon-owned persisted chat history and terminal commit behavior; verify documentation matches implemented sync and commit semantics and Prettier check passes.

## 3. Client bindings, workspace source and shell state

- [x] 3.1 Add transient client bindings/reducers for the chat session-list and transcript streams: snapshot replacement, page prepend/append with deduplication, live upsert/append/remove, cursor gap reset, malformed frame rejection and dispose. Verify client unit tests cover paging, duplicate/late frames, gap recovery, removals and non-persistent transient partitions.
- [x] 3.2 Extend the workspace source contract with optional persistent-history operations and authoritative committed-turn fields, and implement them in `DaemonChatWorkspaceSource` over the new bindings/commands while keeping `UnavailableWorkspaceSource` and in-memory fake sources compatible. Verify source tests cover list/load/older pages, subscriptions, selection update, fork, delete, chat submit/stop, authoritative adoption after streaming and safe failures.
- [x] 3.3 Extend `ShellModel` to merge local unsaved sessions with persisted summaries by id, apply live session/transcript updates, restore selection and context usage, page older sessions/messages, adopt committed turns/stopped partials by message id, handle fork/delete/error/route states and keep drafts/attachments window-only. Verify shell tests cover reload-equivalent reconstruction, first commit replacing a local placeholder, live updates, paging errors, fork/delete, missing route and existing streaming/retry behavior.
- [x] 3.4 Update `docs/design.md` shell/client state paragraphs that currently claim sessions stay session-only; verify the documented behavior matches restored history and Prettier check passes.

## 4. Shared UI for saved history

- [x] 4.1 Add sidebar history controls for older sessions, live busy/order updates and confirmed idle-session deletion using shared `Button`, `IconButton`, `PressHighlight`, `StatusBadge`, `Alert`, `LoadingState` and `AdaptiveModalSheet` primitives with semantic tokens (`sidebar`, `surface0`, `surface1`, `border`, `foreground`, `foregroundMuted`, `danger`). Verify browser/StoryLite tests cover keyboard, pointer and touch operation, 44-unit touch targets, compact and wide layouts, focus restoration after delete and failure/retry states.
- [x] 4.2 Add the transcript `Load older messages` control with loading/error/retry states, anchored prepend that preserves the visible message, restored stopped markers and no reasoning block, using shared `Button`, `Stack`, `Alert` and the existing reading-anchor row layout. Verify browser/StoryLite tests cover compact and wide layouts, pointer/touch sizing, scroll anchoring, no duplicates and idempotent retry.
- [x] 4.3 Update provider-removal and stale session-only copy in Models/sidebar/shell so saved chat transcripts are described as retained across reloads and provider removal; update `docs/design.md` UI behavior and verification limits text for saved history, paging and deletion. Verify targeted model-settings/chat tests, browser copy assertions and Prettier check pass.

## 5. Integrated verification

- [x] 5.1 Add browser acceptance against an isolated local daemon and deterministic fake provider covering committed session restore after reload and daemon restart, per-session selection/title/context usage, Stop partial persistence, failed-turn non-persistence, fork/delete, older session/message paging, live updates from another connection, reasoning exclusion, provider removal retaining sessions and unavailable-model read-only behavior. Verify the acceptance suite passes with `CHROMIUM_PATH` and leaves no external requests, servers or secret leaks.
- [x] 5.2 Run `openspec validate add-chat-session-persistence --strict` and `pnpm run ci`; perform a real local restart smoke (create chat, restart daemon, reopen history) and record results plus any pre-existing failures in `tasks.md` and `docs/design.md` verification limits. Verify all checks pass after the last edit and no test servers remain.

## Verification evidence

- 2026-12-26 final verification: `pnpm exec openspec validate add-chat-session-persistence --strict` passed; `pnpm run ci` passed Prettier, ESLint, workspace typecheck, 163 Vitest files / 1,766 tests, and OpenSpec validation.
- Real isolated daemon restart smoke passed with three successive `packages/daemon/dist/runtime/main.js` processes: disconnected client commit, busy rejection, idempotent replay, durable fork, restart restoration, daemon-built provider history, real client registry dropped-frame catch-up, deletion across restart, owner-only database permissions and no runtime-token or provider-key bytes in persistent files.
- Browser acceptance with `CHROMIUM_PATH=/usr/bin/chromium` passed 15/15 LLM tests (chat, history, streaming and catalog), 16/16 selected shell/StoryLite tests and 11/11 `pnpm run test:chat` fixture tests; no external requests, servers or leaks remained. The fixture export uses `--clear` so Metro cannot reuse the production resolver graph.
- No pre-existing failures appeared in the final CI run. Static StoryLite export remains blocked by the pre-existing React Native `import typeof` syntax error under Node v22.22.0 and is not used for these checks; native iOS/Android touch and screen-reader behavior remains unverified on this Linux host.

## Workflow follow-up

- Archive the change after review and verification are complete.
- Update `THIRD_PARTY_NOTICES.md` only if implementation adapts Paseo source; this plan expects original code and no new notice.
