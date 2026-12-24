# Tasks

## 1. Preflight, toolchain and provenance (orchestrator)

Ownership: orchestrator owns all root files, package manifests/tsconfigs/exports, lockfile, notices and shared configuration. Subagents never edit these. Scout is read-only.

- [x] 1.1 Run `scout-paseo-sync` read-only against `/tmp/paseo-ref` at `24017c51a4a9371c662b3b7636b79ee22b87f4ef`: confirm the exact copied/adapted/dropped file map, import and dependency closure, test files, line counts, license headers and Paseo coupling to remove. Verify the report names every candidate file and distinguishes copied, adapted, new and dropped files; no files are edited.
- [x] 1.2 Establish the toolchain once: add root dev dependencies (`vitest` 4.1.12, `@types/node` 22.20.5), `vitest.config.ts`, root `build`/`typecheck`/`test` scripts; add package dependencies (`zod` 4.6.7 in protocol, workspace protocol in daemon/client, `mobx` 7.1.8 in client), package `tsconfig.json` project configuration, exports and typecheck scripts according to `design.md` section 12. Verify `pnpm install` succeeds, `pnpm exec vitest --version` reports 4.1.12, and `pnpm run format:check` passes on the new/changed config files.
- [x] 1.3 Add `THIRD_PARTY_NOTICES.md` with Paseo attribution (`0.22.4`, commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef`), the upstream copyright and the full Apache License 2.0 text, and document the per-file header format used by derived source and test files. Verify the notice contains the commit, version, copyright and Apache text, and that no Paseo brand assets are present.

## 2. Protocol sync contract (protocol subagent, owns `packages/protocol/src/**`)

Dependency: task 1.2 setup. Protocol must land before daemon/client contract work. Preserve Apache-2.0 headers and modification notices on Paseo-derived files.

- [x] 2.1 Implement the zero-Zod sync descriptor contract: stream/collection descriptors, global sync-id cursor/meta types, versioned items/removals, live update payloads, `SyncErrorEnvelope`, transaction descriptor and wire types; keep `@ophinion/protocol/sync/descriptor` free of Zod runtime imports. Add tests for derived message types, nested args, type-only wire mapping and runtime import isolation. Verify `pnpm --filter @ophinion/protocol run typecheck` and targeted Vitest protocol tests pass.
- [x] 2.2 Implement structural Zod wire schemas and factories for sync request/response/update, collection snapshot/delta, error envelopes and transaction request/response; reject malformed payloads, non-integer/negative sync ids and unknown discriminator variants; add tests for snapshots, deltas, live updates, transactions, errors, forward-compatible optional fields and structural-only schemas (no transform/catch/preprocess). Verify targeted protocol schema tests pass.
- [x] 2.3 Add protocol integration/export tests for `@ophinion/protocol/sync`, error and transaction subpaths, including a sample generic resource fixture and an oversized/invalid payload case. Verify `pnpm --filter @ophinion/protocol run typecheck` and all protocol tests pass, and report any deviation from Paseo's contract.

## 3. Daemon sync layer (daemon subagent, owns `packages/daemon/src/**`)

Dependency: protocol contracts (task 2) and setup. May run in parallel with client after protocol is frozen. Do not import Paseo session delivery, owned subscriptions, relay or agent-domain code.

- [x] 3.1 Implement `SyncSequencer` and `VersionedCollection` with injected global sync ids, unchanged/repeated-write suppression, snapshot/delta reads, explicit snapshot reasons, bounded tombstones/expiry and projection-only documentation. Add tests for monotonic global ids, latest-value-after-cursor, no advance on unchanged/repeated removal, tombstones and expiration. Verify targeted daemon tests pass.
- [x] 3.2 Implement `MemoryCollectionBackend` over a source-of-truth reader: epoch creation, serialized reads/writes, subscribed re-read once, idle dirty marking, unknown-partition ignoring, direct projection updates, metadata sequence sharing, bounded retained-partition LRU, evict/new-epoch, active-change callbacks, close and error reporting. Add tests for all these behaviors, including a change during an in-flight read and tombstone horizon expiry. Verify targeted daemon tests pass.
- [x] 3.3 Implement the narrow sync delivery seam and request handler: authorize before read/subscribe, attach-before-read, bounded live buffering, response-first relay with `prevSyncId`, hidden-event no-advance, new-epoch relay, release detach, malformed/unknown handling and structured error mapping. Add tests using a generic stream/collection fixture and in-memory delivery host. Verify targeted daemon tests pass.
- [x] 3.4 Implement the generic transaction handler: validation/authorization, `clientId:transactionId` idempotent cache, same-intent replay, conflicting-intent `conflict`, accepted `syncId`, rejected envelope mapping and logged generic `internal` failures. Add tests for accepted, rejected, duplicate, conflicting duplicate, internal failure, bounded cache and shutdown cleanup. Verify targeted daemon tests pass.
- [x] 3.5 Add daemon sync exports/index and integration tests connecting a collection backend, request handler, delivery seam and transaction handler. Verify `pnpm --filter @ophinion/daemon run typecheck` and all daemon sync tests pass; report deviations and any remaining Paseo coupling.

## 4. Client sync engine (client subagent, owns `packages/client/src/**`)

Dependency: protocol contracts (task 2) and setup. May run in parallel with daemon after protocol is frozen. Keep `src/sync/**` free of MobX and React imports; MobX only in `src/mobx/**`. Do not import Paseo or daemon package in tests.

- [x] 4.1 Implement immutable stream/collection reducers with sync-id replay safety, `compare` ordering, metadata handling and `WeakMap` version side tables. Add tests for snapshot/delta/live folding, stale/duplicate sequence ignoring, unchanged-state identity, metadata updates, removals and `compare` ordering. Verify targeted client reducer tests pass.
- [x] 4.2 Implement bounded pending live-frame queue (ring/head-index, exact count and UTF-8 byte accounting), persistence LRU with error reporting, deterministic scheduler and capped exponential backoff policy. Add tests for exact frame/byte budgets, freed-capacity reuse, overflow failure, persistence eviction and failure reporting, backoff growth/reset and timer cleanup. Verify targeted client tests pass.
- [x] 4.3 Implement the partition/session state machine and store registry: shared partitions, subscribe/unsubscribe lifecycle, initial snapshot/changes, complete paged catch-up, cursor advancement, live continuity, gap/epoch handling, reconnect/disconnect generation guards, stale cached hydration, single-flight catch-up, held-frame replay, stuck-head bound, manual retry and teardown. Add tests for all listed behaviors using a deferred fake host. Verify targeted client registry/race tests pass.
- [x] 4.4 Implement optimistic overlay storage and rejected state: stacking, independent rollback, commit/settle, authoritative-before-commit settlement, ghost removal when host never keeps state, reconnect persistence in memory, pending keys and bounded rejected entries with clear/supersede semantics; never persist overlay data. Add tests for projection across shared subscribers, persistence exclusion, commit/rollback, rejection rollback with code/message, stacked overlays and rejection cap/clear. Verify targeted client tests pass.
- [x] 4.5 Implement the client transaction client: monotonic transaction ids, submit with optional overlay, accepted commit + catch-up, rejected rollback + rejected state, disconnected fail-fast `unavailable`, idempotent same-id retry after unknown outcome, bounded outbound queue and no durable offline queue. Add tests for accepted/rejected/duplicate/conflict/timeout/disconnect cases and queue bounds. Verify targeted client tests pass.
- [x] 4.6 Implement the thin MobX adapter over a sync store: observable status/data/pending/rejected/error, computed readiness/staleness, actions retry/loadOlder/clearRejection, disposal, no React imports. Add tests with `autorun`/reaction for status/data/pending/rejected updates, actions and disposal. Verify the adapter tests pass and `rg` confirms no `mobx`/React imports in `packages/client/src/sync/**`.
- [x] 4.7 Add client exports/index and an end-to-end client test over the fake host covering snapshot, live update, gap catch-up, reconnect, transaction acceptance/rejection and MobX observation without daemon imports. Verify `pnpm --filter @ophinion/client run typecheck` and all client tests pass.

## 5. Review (reviewer, read-only)

Dependency: protocol/daemon/client implementation tasks complete.

- [x] 5.1 Review the integrated diff against `proposal.md`, `specs/client-daemon-sync/spec.md`, `design.md` and `tasks.md`: check license headers/modification notices, no Paseo app/relay/agent/React coupling or brand assets, no out-of-scope learning-domain or plugin/UI code, pattern and data-structure rules (no unbounded collection, no hot `Array.shift`, no Singleton), error classification (no swallowed errors, no leaked internals, stable codes), edge-case tests (not tautological), and shared-file ownership. Verify the review report lists findings with file/line references and severity; reviewer makes no edits.
- [x] 5.2 Orchestrator resolves accepted review findings (or documents an accepted risk with rationale) and reruns the affected targeted tests/typecheck. Verify every finding has a resolution or explicit accepted-risk note, and affected checks pass after the last fix.

## 6. Integration verification and delivery (orchestrator)

Dependency: tasks 1–5 complete. Run checks after the last edit; subagent output is evidence, not the gate.

- [x] 6.1 Run per-package typecheck and targeted tests: `pnpm --filter @ophinion/protocol run typecheck`, `pnpm --filter @ophinion/daemon run typecheck`, `pnpm --filter @ophinion/client run typecheck`, and the protocol/daemon/client sync test files. Verify all commands exit zero.
- [x] 6.2 Exercise the named edge cases explicitly with tests/CLI and record evidence: empty subscription; no cursor → snapshot; expired cursor → snapshot; cursor at head → empty changes; live frame with sequence gap; epoch/reset change; complete paged catch-up; optimistic overlay commit vs rollback; rejected transaction code; duplicate/stale sequence; duplicate/conflicting transaction; disconnect/reconnect; capped retry backoff; tombstone/cache cap; oversized page/snapshot; malformed and unknown wire variants; hidden live event; pending hold overflow. Verify each case has a passing assertion or documented command output.
- [x] 6.3 Run repository checks in order: `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run openspec:validate`, and final `pnpm run ci`. Verify every command exits zero after the last edit; if any check exposes a pre-existing unrelated failure, report it without fixing unrelated code.
- [x] 6.4 Audit provenance and scope: every derived file has Apache-2.0 copyright/modification header, `THIRD_PARTY_NOTICES.md` names Paseo version/commit and contains the license, no Paseo brand assets, no out-of-scope Paseo subsystems or learning-domain/plugin/UI code. Verify with targeted `rg`/file-list commands and record the result.
- [x] 6.5 Commit verified work with conventional commits, selective to this change (orchestrator only). Verify `git status` contains no unintended files and commit messages follow conventional commit format.

## Workflow follow-up

- After green checks and explicit user confirmation, archive `add-sync-foundation` with the OpenSpec archive workflow and validate the archived specs.
- Propose the next milestone as its own OpenSpec change (plugin contract + host skeleton) without implementing it here.
