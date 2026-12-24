# Tasks

## 1. Setup and orchestration

Ownership: orchestrator owns root/project manifests, exports, lockfile and runtime composition edits.

- [x] 1.1 Confirm current `add-daemon-runtime`/`add-llm-gateway` specs are available, add protocol/daemon/client package exports for `learning` subpaths, and keep shared package/lockfile ownership with the orchestrator. No new external runtime dependencies are required; reuse existing sync/daemon/client/protocol packages and Node stdlib.
- [x] 1.2 Confirm no Paseo source applies to the learning domain; new files are original Ophinion code and require no `THIRD_PARTY_NOTICES.md` entry.

## 2. Learning protocol contract

Ownership: protocol subagent owns `packages/protocol/src/learning/**` only. Orchestrator owns `packages/protocol/package.json` exports.

- [x] 2.1 Add zero-Zod `descriptor.ts` for learning constants, bounds, event/intent types, concept/attempt/mastery/plan view types and sync descriptors (`learning.graph`, `learning.plan`, `learning.graph` transaction, `learning.attempts` transaction). Keep descriptor free of runtime imports except type-only imports.
- [x] 2.2 Add structural `schemas.ts` for all wire DTOs/intents/views/meta and transaction requests; reject invalid/unknown variants, malformed fields and bounds; preserve unknown optional keys stripping; no transform/pipe/strict.
- [x] 2.3 Add `index.ts` and tests for descriptor/schema round-trips, invalid intents, bounds, transaction descriptors and zero-Zod descriptor static check. Run protocol typecheck/tests/eslint/prettier.

## 3. Daemon learning core

Ownership: daemon learning subagent owns `packages/daemon/src/learning/**` only. Do not edit runtime composition, package.json, protocol/client packages, OpenSpec or git; orchestrator integrates and owns composition edits. Read `packages/protocol/src/learning` after protocol subagent completes; use existing sync `MemoryCollectionBackend`, `SyncSequencer`, `SyncDomainError`, `createSyncTransactionHandler`, `createSyncCollection` patterns.

- [x] 3.1 Implement `journal.ts`: append-only `<dataDir>/learning/journal.jsonl` with serialized append queue, schemaVersion/seq/type/payload/recordedAt validation, incomplete trailing fragment tolerance, malformed committed data/sequence gap/newer schema refusal, atomic snapshot write (`snapshot.json` tmp+rename), snapshot+tail load, flush/close, and bounded typed errors that never leak payload secrets.
- [x] 3.2 Implement pure `model.ts`: event validation and deterministic reduction; concept upsert/prerequisite/remove rules with missing/self/cycle/dependent validation and bounded fields; attempt recording; mastery state derivation; interval ladder/stage reset; diagnostic behavior; unlocked/frontier; pure daily plan computation with reason buckets, topic interleaving, unmet prerequisites, deterministic ordering and limit/metadata.
- [x] 3.3 Implement `core.ts` and `projections.ts`: `LearningCore` initialization (load snapshot/journal, derive state, register `learning.graph`/`learning.plan` resources and `learning.graph`/`learning.attempts` transactions through the runtime registry, publish plan/graph from memory backends on events, return accepted sync ids after journal append + publication, reject without mutation, flush/close). Keep journal as source of truth and projections derived.
- [x] 3.4 Add unit tests for journal, pure model, graph validation, attempts/diagnostics, mastery/schedule, plan priority/interleaving/frontier/bounds, replay determinism, snapshot/tail/corrupt-tail/schema refusal, shutdown flush/restart. Run daemon typecheck, targeted Vitest, ESLint, Prettier.

## 4. Client learning helper and runtime composition

Ownership: client subagent owns `packages/client/src/learning/**` only; orchestrator owns `packages/client/src/index.ts`, `packages/client/package.json`, `packages/daemon/src/runtime/composition.ts`, `packages/daemon/src/index.ts`, and integration tests.

- [x] 4.1 Implement `packages/client/src/learning/index.ts` using existing `SyncedStoreRegistry`, `SyncTransactionClient` and protocol learning descriptors/schemas: `openLearningStores(registry)` for graph/plan stores and a typed learning command client (`upsertConcept`, `setPrerequisites`, `removeConcept`, `recordAttempt`) returning transaction results; no local learning logic, no direct journal access, no React dependency; expose via client package `./learning` export (coordinate with orchestrator for index/package export).
- [x] 4.2 Add client tests with fake host/registry: empty learning stores, accepted command intents/results, structured rejection passthrough, live graph/plan update after authoritative frames, transaction retry/idempotency surface, no MobX/React imports in learning helper. Run client typecheck, targeted tests, ESLint, Prettier.
- [x] 4.3 Orchestrator integrates `LearningCore` into `createDaemonRuntime`: initialize before server starts, register learning resources/transactions, expose learning service, close/flush on shutdown, ensure empty runtime still starts without network/plugins, and add daemon runtime/loopback integration tests (empty snapshots, transaction graph/attempt, live plan/graph, rejection, restart replay, duplicate retry). Update runtime specs/tasks as needed and run full checks.

## 5. Review, verification and commit

Ownership: reviewer read-only; orchestrator integrates and commits.

- [x] 5.1 Independent review of learning core diff against spec/design/tasks: journal truth/durability/corruption/snapshot semantics, DAG/cycle/removal rules, mastery/scheduling determinism and demotion, plan ordering/interleaving/caps, sync publication/ack ordering, runtime shutdown, client contract, bounds/error taxonomy, test quality. Resolve findings or record accepted risks in this file.
- [x] 5.2 Explicit edge-case verification: empty graph/plan snapshots; missing prerequisite/self/cycle/dependent rejection; diagnostic/mastery transitions/demotion; interval ladder and partial/incorrect reset; interleaving/unmet prerequisites/plan cap; replay equality; incomplete trailing journal, corrupt non-tail, seq gap, newer schema, snapshot+tail, corrupt/stale snapshot; live graph/plan update; duplicate transaction retry; runtime stop/restart; client command/store integration.
- [x] 5.3 Run after last edit: `pnpm exec openspec validate add-learning-core --strict`, scoped Prettier check for changed files, `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run openspec:validate` (or `pnpm run ci` if no unrelated working-tree blockers; report unrelated blockers without fixing them). Fix failures in this change.
- [x] 5.4 Commit verified work with conventional commits selective to this change and push to `origin/main`. Report files, checks, deviations, accepted risks and next work.

## Out of scope follow-ups

- Goals, materials/extraction, session UI and first-party plugin exercise/session modes build on this core in later changes.
- Journal truncation/retention, migrations beyond schema v1, durable cross-restart transaction outcomes and sync-id persistence are separate reliability changes.

## Review resolutions

Resolved after the independent review:

- P1: `learning.plan` projection reads now recheck the clock and mark/recompute the projection when due/eligible plan content changes, so a fresh read/snapshot after time advancement includes newly due reviews/relearn items; `LearningCore.plan()` remains clock-driven. No timer push at a due instant is added.
- P2: `LearningCore.init` validates the replayed/snapshot-derived state through the model invariant validator and wraps replay failures as structured `LearningJournalError` startup refusals; cyclic and dangling committed journals are rejected.
- P2: a complete unterminated trailing record with a gap/duplicate/out-of-order sequence is now a sequence refusal instead of being truncated; crash-tail truncation applies only to unparseable/shape-invalid fragments, and multi-byte UTF-8 repair uses byte offsets with a regression test.
- P2: once journal append and state reduction succeed, projection publication failure is reported and the transaction returns an accepted result with the current sequencer/publication head; the runtime transaction cache prevents same-id retries from re-appending. State application is previewed before append. Added publish-failure + retry coverage.
- P3: append/truncate failures mark the in-memory journal unloaded so the next append re-reads and repairs from disk; protocol timestamp schemas require parseable timestamps and journal sequence schemas require safe integers; `DaemonRuntime.learning` is a narrow read-only facade (`conceptViews`, `conceptView`, `plan`, `journalSeq`); tests added for multi-byte repair, unterminated sequence refusal, cyclic/dangling replay refusal, plan time refresh, planLimit, publish failure/idempotency, schema bounds, and empty plan metadata.
- Journal repair now truncates only an ignored uncommitted trailing fragment before the next append; committed history is never rewritten.

Accepted risks:

- Snapshot state is structurally validated and versioned but not checksum-verified against journal replay; a fabricated valid v1 snapshot at or behind journal tail is trusted as a cache.
- Concept count is bounded by schema; total journal/attempt/self-explanation size is not yet capped or retained/compacted beyond snapshots; journal retention/compaction is a separate reliability change.
- Cross-restart/concurrent duplicate transaction outcome guarantees and sync-id persistence remain owned by the separate durable-commit/sync-transaction hardening changes; within one runtime the existing handler cache handles completed outcomes.
- Attempt scheduling uses journal `recordedAt`; client `answeredAt` is preserved metadata only. Concept upsert is a full replacement (omitted description clears it, omitted topic defaults to `general`).
- Plan projection refresh is read/event-driven; no timer pushes a due-time transition to an idle connected subscriber.
- Goal/material/session UI and plugin exercise/session generation remain out of scope follow-ups.
