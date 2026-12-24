# Tasks

## 1. Setup, toolchain and provenance

Ownership: orchestrator owns root package manifests, exports, lockfile and shared config. This step runs before subagent work.

- [x] 1.1 Add the pinned WebSocket server/client dependency `ws@8.23.4` and `@types/ws@8.18.2` to `@ophinion/daemon`; add package exports `@ophinion/protocol/runtime`, `@ophinion/daemon/runtime`, `@ophinion/client/transport` and the daemon `start` script. Verify `pnpm install` and existing package typechecks remain green.
- [x] 1.2 Confirm no Paseo runtime code was copied; new runtime/transport files are original Ophinion files and need no `THIRD_PARTY_NOTICES.md` change.

## 2. Runtime protocol contract

Ownership: protocol subagent owns `packages/protocol/src/runtime/**` only. Orchestrator owns `packages/protocol/package.json` (already updated).

- [x] 2.1 Add `packages/protocol/src/runtime/descriptor.ts`: zero-Zod runtime message constants/types for `runtime.hello`, `runtime.welcome`, `runtime.ping`, `runtime.pong`, `runtime.unsubscribe`, `runtime.unsubscribe.response`, `runtime.error`, protocol version, bounds and helper type guards. Reuse `SyncErrorEnvelope` for errors.
- [x] 2.2 Add `packages/protocol/src/runtime/schemas.ts`: structural Zod schemas for each runtime message and payload, bounded ids/versions/timestamps, malformed/unknown variants rejected, unknown optional keys tolerated, no runtime Zod imports in descriptor.
- [x] 2.3 Add `packages/protocol/src/runtime/index.ts` exports and tests covering round-trips, malformed/unknown variants, bounds, protocol version guard, error envelope reuse and zero-Zod descriptor static import. Run `pnpm --filter @ophinion/protocol run typecheck` and targeted Vitest.

## 3. Daemon runtime composition and WebSocket server

Ownership: daemon subagent owns `packages/daemon/src/runtime/**` only. Do not edit package.json, root config, protocol/client files, OpenSpec, or git. Orchestrator owns shared exports and package manifest.

- [x] 3.1 Implement connection state and auth token handling: injectable token or token file loader/creator (`<dataDir>/runtime/token`, 0600 under 0700), insecure-mode rejection, SHA-256 + `timingSafeEqual` verification, per-connection auth state, handshake timeout and connection cleanup.
- [x] 3.2 Implement the local HTTP + `ws` WebSocket server: loopback default, configurable host/port, origin allowlist on upgrade (403 for disallowed browser origins), hard/app frame bounds mapping to `too_large`, JSON parsing and schema validation, structured `runtime.error` envelopes, heartbeat ping/pong termination, bounded connection tracking and graceful listener close. No pre-auth state dispatch.
- [x] 3.3 Implement routing: route registry for sync resources (by request type, duplicate conflict) and sync transactions; `runtime.hello/welcome`, `runtime.ping/pong`, `runtime.unsubscribe` (connection-scoped owner lookup via delivery) and settings routing (`llm.settings.request` as authenticated local admin). Wire `handleSyncRequest` with `createInMemorySyncDelivery` source-bound send and connection detach on close. Validate malformed requests and never leak internal errors.
- [x] 3.4 Implement the composition root `createDaemonRuntime`: shared `SyncSequencer`, in-memory delivery, plugin host, LLM stores/config/secrets/grants/permissions/workspace/tasks/queue/provider registry/built-in providers/tools/MCP/web/gateway/projections/settings router (with live routing cache hook), automatic registration of the five LLM sync resources, generic resource/transaction registration, startup with empty data dir and no network/provider work, and idempotent bounded shutdown (connections, delivery, gateway, plugin host, stores/projections). Export runtime APIs from `packages/daemon/src/runtime/index.ts` and `packages/daemon/src/index.ts` (coordinate with orchestrator if index ownership is required).
- [x] 3.5 Implement process entry `packages/daemon/src/runtime/main.ts`: environment config, token file load/create, start runtime, address logging without token, SIGINT/SIGTERM graceful stop, non-zero startup failure. Do not print secrets.
- [x] 3.6 Add daemon runtime tests: token file/auth/version/timeout/origin/frame errors, malformed/unknown frames, route conflict, real loopback WebSocket sync snapshot/delta/live subscription, transaction accept/reject/duplicate/conflict, LLM settings request + projection update, unsubscribe isolation, connection-close cleanup, plugin host close, graceful repeated shutdown, empty startup without network. Run targeted Vitest, daemon typecheck, ESLint and Prettier.

## 4. Client WebSocket transport

Ownership: client subagent owns `packages/client/src/transport/**` and `packages/client/src/index.ts` (only to export transport; do not touch other client files). Orchestrator owns `packages/client/package.json`.

- [x] 4.1 Implement `WebSocketSyncHost` in `packages/client/src/transport/web-socket-host.ts` implementing `SyncHost`: injectable WebSocket/factory, hello/welcome auth, connected/connecting/reconnecting/closed status with listener isolation, request id assignment, pending request correlation/timeout/cap, `SyncRpcError` mapping, response type checks, disposal cleanup.
- [x] 4.2 Implement `observe` subscriptions: snapshot/update dispatch by subscription id, unknown-frame ignore, observer attach/replace/remove semantics, initial response validation, best-effort `runtime.unsubscribe` on release, connection-loss pending rejection and observer error notification, capped exponential reconnect with backoff reset on welcome, no offline queue, idempotent dispose.
- [x] 4.3 Add transport exports and tests using a deterministic fake WebSocket and scheduler (plus a real-socket integration test against a small local echo/protocol server if useful): handshake failure/version mismatch, request correlation/error/timeout/cap, response type mismatch, snapshot/update/unknown subscription, release/unsubscribe, disconnect rejection, reconnect/backoff cap, disposal, status listener isolation, no MobX/React imports. Run client typecheck, targeted Vitest, ESLint and Prettier.

## 5. Integration review and verification

Ownership: reviewer read-only; orchestrator integrates and commits.

- [x] 5.1 Run an independent review of the diff against this change's spec/design/tasks, error taxonomy, resource bounds, auth/origin/token security, connection cleanup, reconnect behavior, plugin/LLM composition, and test quality. Resolve findings or record accepted risks under `## Review resolutions` in this file.
- [x] 5.2 Verify edge cases explicitly: pre-auth request rejected, invalid token, origin rejection, protocol mismatch, handshake timeout, malformed/unknown/oversized frame, empty snapshot, cursor at head, live subscription, unsubscribe of another connection's id, disconnect cleanup, transaction duplicate/conflict, LLM settings request/admin context, reconnect catch-up, reconnect backoff cap, graceful repeated shutdown, token file permissions. Record passing evidence.
- [x] 5.3 Run full verification after the last edit: `pnpm exec openspec validate add-daemon-runtime --strict`, `pnpm run ci` (Prettier, ESLint, typecheck, build/tests, OpenSpec validation), and confirm no unintended files. Fix any failures before commit.
- [x] 5.4 Commit verified work with conventional commits, selective to this change (orchestrator only), and push to `origin/main`. Report files changed, checks/results, deviations, accepted risks and next change.

## Out of scope follow-ups

- Learning core journal, graph, mastery, repetitions and daily plan register through the runtime resource/transaction registries in the next change.
- Plugin management transport/UI and app connection/settings screens consume the runtime and client transport in later changes.

## Review resolutions

Resolved after the independent review:

- P1: `LlmSettingsRouter` now has non-network startup projection initialization (`initializeProjections`) that publishes persisted routing/tools/groups, offline provider snapshots and installs the permission subscription before `gateway.recover()`. `flush()` uses local initialization and always runs during shutdown (no network probe; no `isSettingsTouched` gate).
- P1: client release while the initial subscribe request is pending now sends a late `runtime.unsubscribe` for the returned subscription id.
- P1: `RuntimeConnectionPort` exposes `isOpen`; sync authorization checks it before and after authorize so a connection closed during authorization cannot create an orphan delivery owner/backend subscription.
- P2: shutdown order is `server → dispatcher → settings flush/dispose → pluginHost → gateway → projections → delivery`.
- P2: subscribe error envelopes are mapped to `SyncRpcError` before requiring `subscriptionId`; overlong request ids and empty response types reject immediately; pending-cap overflow returns retryable `unavailable`.
- P2: closes have a bounded close-grace timer (default 1s) that terminates peers ignoring the close handshake; default loopback origin policy is documented in design.
- P2: added real client↔daemon loopback integration coverage in `tooling/runtime-transport.test.ts` (sync snapshot/live, settings, transaction, reconnect catch-up), close-during-authorize race test, persisted offline projection assertions, release-before-snapshot and error-before-id tests, token symlink rejection, connection close-grace tests, and env normalization checks.
- P3: binary oversized frames map to `too_large` before the text-frame check; dead dispatcher `serverVersion`/route owner metadata removed; token-file reads use `O_NOFOLLOW` and the same handle for stat/read; empty `OPHINION_DAEMON_ORIGINS` uses defaults and `OPHINION_DAEMON_TOKEN` is trimmed; `gateway.recover()` moved after server/plugin construction.

Accepted risks:

- Offline provider snapshots published at startup use `status: unreachable` with diagnostic "Provider status has not been checked yet" so daemon startup performs no network probe; the first settings request or explicit test/refresh replaces it with real status.
- Persisted pending permission requests are interrupted by `PermissionEngine.load()` per its contract and are not replayed; the runtime installs the permission subscription before `gateway.recover()` so new requests from recovered tasks publish normally.
- Transaction `clientId` remains request-supplied for reconnect idempotency under single-user local trust; no per-connection subscription or in-flight caps beyond global connection/frame/route/pending bounds.
- Malformed/unparseable inbound client frames are reported through `onError` and ignored; uncorrelatable pending requests fail by timeout.
- Windows ACL behavior for the 0600 token file is unaudited; default `port: 0` is suitable for tests/embedding and needs discovery/config for a persistent local setup; non-loopback bind/TLS is operator responsibility.
- Shutdown uses bounded per-step timeouts; a stuck cleanup may be abandoned after its timeout, with forced socket termination and process exit as the fallback.
