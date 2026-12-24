# Proposal

## Why

Ophinion's daemon is the single writer and source of truth, while clients hold MobX observable state fed by WebSocket slices, client transactions and cursor-based recovery (`docs/direction.md` sections "Client and synchronization" and "v1 scope"; `docs/system-design.md` sections 4 and 5). The repository is currently a scaffold with no sync implementation, so the plugin host and UI milestones have no state transport to build on.

Paseo already has a compact sync core (descriptors, wire schemas, a versioned collection projection, live relay, client store registry and optimistic overlays) under Apache-2.0. Adapting that proven structure now establishes one protocol, one daemon projection layer and one client engine before any plugin or UI code depends on them, while explicitly reconciling Paseo's partition-local cursor model with Ophinion's system design.

## What Changes

- Add the protocol sync contract:
  - stream and collection resource descriptors, versioned item/removal envelopes, request/response/update message types;
  - a daemon-global monotonic sync id carried by reads, changes, updates and transaction acknowledgements, together with a per-partition epoch that identifies resets;
  - cursor-based read metadata covering snapshot versus changes, reasons for snapshots, and paged continuation;
  - a structured error/rejection envelope with stable codes, a separate human message, retryability and optional bounded details;
  - transaction request/response envelopes with a monotonic client transaction id and idempotency scope;
  - structural wire schemas and validation boundaries that reject malformed or unknown variants instead of coercing them.
- Add the daemon sync layer:
  - `VersionedCollection` as a derived, recomputable projection keyed by global sync ids, with bounded tombstones and explicit expiry;
  - an in-memory collection backend over a source-of-truth reader, with bounded retained partitions, live subscriber delivery, snapshot/delta reads and eviction that starts a new epoch;
  - a sync request handler that authorizes before reading/subscribing, attaches live delivery before the authoritative read, buffers frames during the read, relays only newer frames with explicit previous-sync-id continuity, and cleans up subscriptions on abort/release;
  - a transaction handler that accepts or rejects through the envelope, maps operational failures to stable codes without leaking internals, and deduplicates retried transactions by client and transaction id;
  - projection-only boundaries: synced collections never hold or label themselves as journal truth.
- Add the framework-agnostic client sync engine:
  - a store registry keyed by resource and arguments, sharing one subscription per partition;
  - collection and stream reducers that are immutable, sequence-aware and safe under replay;
  - cursor persistence with a bounded LRU cache, reconnect catch-up, gap detection, bounded pending-frame hold, and capped exponential retry backoff;
  - optimistic overlays that are visible as unconfirmed, settle only when authoritative state catches up, roll back immediately on rejection, and expose rejected state with its structured reason;
  - transaction submission with monotonic local transaction ids and safe retry of the same transaction id;
  - a thin MobX adapter above the registry that exposes observable status, data, pending/rejected keys and actions without importing React or Paseo app state.
- Establish the repository toolchain and provenance needed by this layer:
  - per-package TypeScript project configuration, workspace build/typecheck/test scripts, Vitest, Zod and MobX dependencies;
  - Apache-2.0 copyright and modification headers on every Paseo-derived file, plus `THIRD_PARTY_NOTICES.md` naming Paseo, version and commit and reproducing the license text.

### In scope

- Paseo-derived protocol sync descriptors and schemas, versioned collection projection, sync request/update relay, client registry/reducers/overlays/persistence/backoff, adapted to Ophinion contracts.
- Generic transaction envelope and handler needed to satisfy the system-design acknowledgement/rejection and optimistic-rollback rules.
- Tests for the sync contract, daemon projection and handler, client engine, MobX adapter and named edge cases.

### Out of scope

- Plugin host, plugin SDK, plugin lifecycle and plugin UI contributions.
- UI tokens, primitives, screens, React components and the design system.
- Learning-domain journal schema, attempts, mastery, repetition queue, daily plan and derived learning projections; this change supplies only the sync mechanism they will use.
- LLM gateway, task queue and model-provider integration.
- Paseo's relay, multi-host routing, terminals, agent providers, accounts, access control, tunnels, worktrees, legacy compatibility shims and React app state.
- Offline synchronization, authentication/handshake, E2EE and multi-user behavior. The event model remains compatible with adding offline sync later, but no offline queueing is implemented.
- Paseo name, logo, brand or marketing assets.

## Capabilities

### New Capabilities

- `client-daemon-sync`: slice subscriptions, snapshot/delta reads, global sync-id and partition-epoch cursors, live update continuity and gap recovery, bounded snapshot resets, transaction acknowledgement/rejection, optimistic overlays with rollback and rejected state, disconnect/reconnect behavior, and the no-offline-sync boundary.

### Modified Capabilities

None.

## Reconciliation with the system design

`docs/system-design.md` section 5 requires a daemon monotonic sync id, monotonic client transaction ids, acknowledgement or rejection with a reason, delta catch-up on a gap, snapshot plus local reset on a too-large gap, and visible optimistic states. Paseo uses a partition-local `{ epoch, seq }` cursor and has no transaction envelope.

This change keeps Paseo's epoch as the partition reset identity but allocates every committed change a daemon-global monotonic sync id. Reads, snapshots, deltas, live updates and transaction acknowledgements all carry that id; clients store `{ epoch, afterSyncId }` per partition and use the global id for catch-up and transaction ordering. Live updates continue to carry the previous id seen by that subscriber so a dropped frame is a visible gap even though ids are sparse within a partition. A stale epoch, expired tombstone horizon, oversized gap or evicted partition produces a snapshot and an explicit reset reason. Client transaction ids are monotonic per client, scoped by client id for daemon-side idempotency, and the daemon replies with accepted plus sync id or rejected plus a structured error.

The append-only journal remains the only source of truth. `VersionedCollection`, partition retention, tombstones and client persistence are derived caches; they can be reconstructed from the source of truth and are never used to rewrite history. No learning-domain journal schema is introduced by this change.

## Impact

- `packages/protocol`: sync descriptors, schemas, error/rejection envelope, transaction envelopes and tests.
- `packages/daemon`: versioned collection projection, memory collection backend, subscription relay, transaction handler and tests.
- `packages/client`: framework-agnostic sync registry, reducers, optimistic overlays, persistence/backoff, transaction client and MobX adapter with tests.
- Root files: package configuration, scripts, dependencies/lockfile, `THIRD_PARTY_NOTICES.md` and license text for Paseo-derived files.
- Existing `apps/*`, `packages/ui`, `packages/plugin-*` and learning-domain behavior are untouched.
