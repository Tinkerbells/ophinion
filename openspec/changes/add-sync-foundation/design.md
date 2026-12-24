# Design

## Context

See `proposal.md` for motivation and `specs/client-daemon-sync/spec.md` for observable requirements. The repository is a pnpm workspace with scaffold-only packages (`packages/protocol`, `packages/daemon`, `packages/client`, `packages/ui`, `packages/plugin-*`, `apps/app`) and root checks that currently pass with zero tests. TypeScript 6.0.3 is strict (`tsconfig.base.json`: `ES2023`, `NodeNext`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), and CI runs Prettier, ESLint with SonarJS, typecheck, tests and OpenSpec validation.

The reference implementation is Paseo v0.22.4 at pinned commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` (`/tmp/paseo-ref`, read-only). Its sync layer is small but coupled to Paseo's session delivery, owned subscriptions, agent timelines, directory projections, SQLite test fixtures and React app. Those couplings are out of scope. The useful core is the sync contract, versioned collection projection, request/live relay, client store registry, reducers, optimistic overlays, persistence and bounded retry.

`docs/system-design.md` sections 4 and 5 require a daemon-global monotonic sync id, client transactions with monotonic local ids and acknowledgement or rejection with a reason, delta catch-up on a gap, snapshot plus reset on a large gap, optimistic changes with rollback and visible unconfirmed/rejected states, and an append-only journal as the only source of truth. Paseo instead uses a partition-local `{ epoch, seq }` cursor with a string error and no transaction envelope. The adaptation below reconciles those models explicitly rather than replacing the system-design contract.

## Goals / Non-Goals

**Goals:**

- One protocol contract with structural Zod schemas, stable error/rejection envelopes, global sync ids, partition epochs and transaction envelopes.
- One daemon sync core that serves versioned collections from a source-of-truth reader, pushes live updates, and accepts/rejects transactions through an idempotent boundary.
- One framework-agnostic client engine with shared partitions, immutable reducers, complete catch-up, bounded pending-frame handling, optimistic lifecycle and capped retry.
- A thin MobX adapter that proves observable models/view models can consume the engine without React.
- One repository toolchain and consistent Apache-2.0 provenance for all Paseo-derived files.

**Non-Goals:**

- No learning-domain journal schema, mastery/repetition/plan projections or plugin loading.
- No UI primitives, screens, React components or design-token changes.
- No WebSocket handshake, relay, multi-host, auth flow, E2EE, frame codecs or offline queue.
- No durable database backend in this milestone; the in-memory collection backend and memory persistence are sufficient to establish the contracts and are the test seams for later durable adapters.
- No Paseo compatibility shims or Paseo application state.

## Decisions

### 1. Provenance, copied files and adaptations

All Paseo-derived code is copied selectively, not vendored wholesale. Each derived file carries an Apache-2.0 header naming the upstream copyright (`Copyright 2025-present Mohamed Boudra`), the Paseo version/commit and a modification notice for Ophinion. `THIRD_PARTY_NOTICES.md` records Paseo, version `0.22.4`, commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef`, the Apache-2.0 license text and the adapted locations. No Paseo logo, name assets, marketing copy, app screens, relay code or third-party components are copied.

| Upstream file (`/tmp/paseo-ref`)                                                                    |     Lines | Destination                                                                                                            | Adaptation                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | --------: | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/protocol/src/sync/descriptor.ts`                                                          |       214 | `packages/protocol/src/sync/descriptor.ts`                                                                             | Zero-Zod contract; rename cursor/sequence fields to `afterSyncId`, `headSyncId`, `prevSyncId`, `syncId`; add `SyncErrorEnvelope`; add transaction wire types; remove agent `wholeTurns`; keep type-only `__wire` style.                          |
| `packages/protocol/src/sync/schemas.ts`                                                             |       161 | `packages/protocol/src/sync/schemas.ts`                                                                                | Structural Zod schemas; add error and transaction schemas; global sync-id validation; keep no transforms/catch/preprocess; remove zod-aot-specific comments that do not apply.                                                                   |
| `packages/protocol/src/sync/resources.ts`                                                           |        55 | Not copied                                                                                                             | Agent queue and archive resources are Paseo domain. Ophinion product resources arrive in domain changes; tests define local fixtures.                                                                                                            |
| `packages/protocol/src/sync/sync.test.ts`                                                           |       217 | `packages/protocol/src/sync/*.test.ts`                                                                                 | Adapt descriptor/schema tests; add error, transaction, malformed and unknown-variant cases; keep zero-Zod descriptor runtime check.                                                                                                              |
| `packages/server/src/server/sync/versioned-collection.ts`                                           |       157 | `packages/daemon/src/sync/versioned-collection.ts`                                                                     | Derive sync ids from an injected global sequencer instead of incrementing locally; rename head fields; explicit expiry; bounded tombstones.                                                                                                      |
| `packages/server/src/server/sync/memory-collection.ts`                                              |       319 | `packages/daemon/src/sync/memory-collection.ts`                                                                        | Use global sequencer and global head sync id; source reader is explicitly a journal-derived projection; bounded partition LRU; report source errors instead of swallowing; close/evict semantics.                                                |
| `packages/server/src/server/sync/handler.ts`                                                        |       163 | `packages/daemon/src/sync/handler.ts`                                                                                  | Replace Paseo `SessionDelivery`/`OwnedSubscription` coupling with a narrow sync delivery seam; structured error mapping; bounded relay buffer; keep authorize, attach-before-read, hidden-event and release semantics.                           |
| `packages/server/src/server/sync/index.ts`                                                          |        13 | `packages/daemon/src/sync/index.ts`                                                                                    | Export the adapted core plus sequencer, delivery seam, error mapping and transaction handler.                                                                                                                                                    |
| `packages/server/src/server/sync/sync.test.ts`, `versioned-collection.test.ts`                      |  709 + 77 | `packages/daemon/src/sync/*.test.ts`                                                                                   | Remove SQLite/timeline/directory/agent fixtures; replace with generic collection/stream fixtures and an in-memory delivery host; retain and extend backend, relay, auth, epoch, tombstone and concurrency tests.                                 |
| `packages/server/src/server/sync/test-utils/{directory,host,sqlite-timeline,timeline}.ts`           |       740 | Not copied                                                                                                             | Paseo directory/timeline/SQLite/WebSocket test fixtures; replaced by generic in-memory delivery host and generic collection/stream fixtures in daemon/client tests.                                                                              |
| `packages/server/src/server/session/owned-subscriptions/{index,replies}.ts`                         |  566 + 70 | Not copied                                                                                                             | Paseo session delivery/owned-subscription routing and compatibility; replaced by a narrow daemon sync delivery seam and an in-memory implementation.                                                                                             |
| `packages/server/src/server/session/owned-subscriptions/{index.test.ts,test-utils/memory-repro.ts}` |  289 + 21 | Not copied                                                                                                             | Paseo delivery tests and memory harness; replaced by generic sync delivery tests in the daemon package.                                                                                                                                          |
| `packages/client/src/sync/registry.ts`                                                              |      1081 | Split across `packages/client/src/sync/{registry,partition,pending-hold,overlays,persistence,backoff,transactions}.ts` | Extract Class/Extract Method refactor; global cursor; error envelope; rejected state; bounded ring buffer instead of `Array.shift`; injected scheduler; no swallowed errors; transaction client; no Paseo `OwnedSubscription` coupling.          |
| `packages/client/src/sync/reducer.ts`                                                               |        13 | `packages/client/src/sync/reducer.ts`                                                                                  | Keep immutable fold contract; use sync-id metadata and structured errors where needed.                                                                                                                                                           |
| `packages/client/src/sync/collection-reducer.ts`                                                    |        80 | `packages/client/src/sync/collection-reducer.ts`                                                                       | Sequence map keyed by `syncId`; immutable rebuild; preserve `compare`, metadata and `WeakMap` side table.                                                                                                                                        |
| `packages/client/src/sync/index.ts`                                                                 |        26 | `packages/client/src/sync/index.ts`                                                                                    | Export adapted and split modules, transaction client and error types.                                                                                                                                                                            |
| `packages/client/src/sync/sync.test.ts`                                                             |      1456 | `packages/client/src/sync/*.test.ts`                                                                                   | Remove cross-package Paseo server/agent/timeline/directory tests; use generic fixtures; retain registry, reconnect, pending-hold, catch-up-race and overlay tests; add rejected-state, transaction, persistence-error, scheduler and MobX tests. |
| `packages/client/src/connection/owned.ts`, `owned.test.ts`                                          | 253 + 149 | Not copied                                                                                                             | Client sync defines a narrow subscription interface; the future WebSocket connection layer owns routing/bootstrap/reconnect buffering.                                                                                                           |
| Paseo app sync/React files                                                                          |         — | Not copied                                                                                                             | No React, hooks, host stores or app state.                                                                                                                                                                                                       |
| Paseo session delivery/owned subscriptions/relay/multi-host                                         |         — | Not copied                                                                                                             | Replaced by a narrow daemon sync delivery seam and an in-memory test implementation.                                                                                                                                                             |

New files not derived from Paseo: protocol `errors.ts`/`transaction.ts`/`sync/index.ts`/`src/index.ts`, daemon `sequencer.ts`/`delivery.ts`/`transaction-handler.ts`/`errors.ts`, client `host.ts`/`transactions.ts`, and `packages/client/src/mobx/*`. The client files split out of Paseo's `registry.ts` (`partition.ts`, `pending-hold.ts`, `overlays.ts`, `persistence.ts`, `backoff.ts`) and the client tests adapted from Paseo's `sync.test.ts` (`registry.test.ts`, `reducer.test.ts`, `pending-hold.test.ts`, `overlays.test.ts`) carry the same Apache-2.0 copyright/modification header as other derived files. Package root `"."` exports require the protocol/daemon/client `src/index.ts` entry files; client `src/index.ts` has the adapted header. All new files remain English and follow the same error/data-structure rules. Upstream candidate source files carry no per-file license header; the upstream root `LICENSE` supplies the copyright and Apache-2.0 terms, so derived copies add both the modification notice and the attribution header.

### 2. Global sync id versus partition cursor

**Decision:** Use a daemon-global monotonic `syncId` as the cursor value, and keep Paseo's `epoch` as the per-partition reset identity.

- `SyncSequencer` allocates non-negative safe integers `1, 2, 3, ...` for every committed change in the daemon, across all resources and partitions. It accepts a starting high-water mark so a future durable daemon can restore it; the in-memory milestone starts at `0`.
- A partition (`resource.prefix` + `resource.key(args)`) has an `epoch` minted when its projection is created or rebuilt. Changing epoch means the partition's history is not addressable by old cursors.
- `VersionedCollection` stores each entry's global `syncId` rather than generating a local sequence. `readAfter(afterSyncId, headSyncId)` returns entries whose sync id is greater than `afterSyncId`; `headSyncId` is the global sequencer value captured for that read. Tombstone expiry is based on the retained sync-id horizon.
- The wire cursor is `{ epoch, afterSyncId }`. Response metadata carries `{ mode, epoch, headSyncId, startSyncId?, hasOlder?, hasNewer?, reason? }`. Versioned items and removals carry `syncId`.
- A live update carries `{ epoch, prevSyncId, syncId, event }`. `prevSyncId` is the previous sync id observed by that subscriber: the response's `headSyncId` for the first relayed frame, then the previously relayed frame's `syncId`. It is not "global previous id" (which could belong to another partition). The relay tracks this explicitly, drops frames at or below the response head, and refreshes the previous id for a new epoch. The client applies a frame only when the epoch matches and `prevSyncId` equals its cursor; a mismatch is a gap/reset trigger, never an out-of-order apply.
- Because sync ids are sparse within a partition (other partitions consume ids), a delta's entries can have gaps in numeric value. That is not a gap in delivery: continuity is checked through `prevSyncId` and the client cursor, while `readAfter` selects all entries newer than the cursor. A cursor at or beyond the head returns an empty delta and advances the cursor to the captured head.

**Why not Paseo's partition-local sequence?** The system design requires one daemon monotonic sync id that clients remember and transaction acknowledgements share. A local sequence cannot compare changes across slices or give a transaction a daemon-wide ordering. Keeping the global id in the collection projection gives one ordering without introducing a global log as truth.

**Why not a single global log with per-partition cursors derived later?** That would make the sync layer own journal ordering and compaction before the journal exists. The journal remains the source of truth; the sync cache is per-partition derived state keyed by a global sequence supplied by the daemon. Durable adapters can restore the sequencer high-water mark and partition epochs from the journal/snapshot.

**Consistency invariant:** a partition read captures `headSyncId` and its entries under the same partition serialization queue. No change to that partition can commit between reading its state and capturing the head. Changes to other partitions during that window only consume later sync ids and do not invalidate the captured pair. A snapshot reflects the captured head and sets the client cursor to it; a subsequent live frame from that partition has a sync id greater than the head and a `prevSyncId` equal to the head.

**Snapshot reasons:** `no_cursor` (no cursor supplied), `epoch_changed` (cursor epoch differs), `cursor_expired` (cursor older than the retained tombstone horizon or otherwise unserviceable), and `changes_too_large` when the delta/snapshot would exceed a configured limit and the read cannot be served incrementally. Collections are not paged in this milestone; an oversized collection snapshot returns a structured `too_large` error rather than a truncated snapshot. The handler defaults to an 8 MiB serialized response bound (`maxResponseBytes`) and a 1,000-entry page limit (`maxPageSize`); a larger requested page limit is clamped before the backend reads. Streams use `limit`, `hasOlder`, `hasNewer` and `startSyncId` for bounded pages; catch-up continues until `hasNewer` is false.

**Transaction ordering:** a committed transaction allocates a global sync id and publishes the resulting update, so the ack's `syncId` is the same ordering point as the projection change. A client can use it to correlate catch-up and optimistic settlement; it never writes a sync id itself.

### 3. Journal truth boundary

The append-only journal (future learning domain) is the only source of truth. In this milestone:

- `MemoryCollectionBackend` accepts a `read(args)` source reader. `read` is the source-of-truth projection: it returns the complete current state of one partition. The backend's `VersionedCollection`, LRU retention, tombstones and epochs are derived, disposable and recomputable.
- `upsert`, `remove`, `setMeta` and `replaceAll` are named and documented as **projection updates** applied by the core after a journal commit (or after recomputation), not as direct source-of-truth writes. Tests use them to model projection refresh; no client can call them directly.
- A transaction handler delegates intent validation and recording to a domain commit callback. The callback records the journal event first, then updates the projection; if projection update fails, the partition can be rebuilt and its epoch reset. The generic handler in this change has no learning-domain intent; tests supply a generic counter/collection intent.
- Snapshots are acceleration for startup/recovery; a lost or evicted projection is rebuilt from the source and starts a new epoch. No sync cache is ever used to rewrite history.

### 4. Protocol contract

Packages and entry points:

- `@ophinion/protocol/sync/descriptor`: zero-Zod runtime contract (descriptors, cursor, error envelope, transaction types). Importing it must not load Zod.
- `@ophinion/protocol/sync`: wire schemas and schema factories; imports Zod.
- `@ophinion/protocol/sync/errors`: error code constants/types and helpers shared by daemon/client; no internal error classes.
- `@ophinion/protocol/sync/transaction`: transaction descriptor and wire types/factories.

Message naming follows Paseo's dotted convention: `<prefix>.sync.request`, `<prefix>.sync.response`, `<prefix>.update`, `<prefix>.transaction.request`, `<prefix>.transaction.response`. Requests carry `requestId`; transactions also carry `clientId` and monotonic `transactionId`. Responses echo `requestId` and include structured errors. Updates carry `subscriptionId`, `epoch`, `prevSyncId`, `syncId` and `event`.

Error envelope:

```ts
interface SyncErrorEnvelope {
  code: SyncErrorCode;
  message: string;
  retryable: boolean;
  domainCode?: string;
  details?: SyncErrorDetails; // bounded JSON values only
}
```

The stable codes are `invalid_request`, `unauthorized`, `not_found`, `conflict`, `rejected`, `too_large`, `unsupported`, `unavailable`, `timeout` and `internal`. `domainCode` names a domain rule (for example `learning.prerequisite_missing`) without changing the transport code. `message` is human-readable; `details` is optional, bounded and free of stack traces, paths or internal error objects. Wire schemas are structural: no transforms, catch or preprocess; malformed payloads, non-integer/negative ids and unknown mode/direction/error variants are rejected. Unknown optional object keys are ignored for forward compatibility, but required fields and discriminators are never guessed. `descriptor` and `schemas` stay separate so thin/CLI consumers can import descriptors without loading Zod, following Paseo's proven split.

### 5. Daemon sync layer

Files under `packages/daemon/src/sync`:

- `sequencer.ts`: `SyncSequencer` with `next()`, `current()`, optional initial high-water mark. One instance per daemon composition root; injected into collection backends and transaction handler. Not a module singleton.
- `versioned-collection.ts`: `VersionedCollection<T>` over `Map<id, { syncId, fingerprint, value }>` and `Map<id, syncId>` tombstones. Bounded tombstones (default 5,000); expiry surfaces as `cursor_expired`. `replace`/`remove` skip unchanged/repeated operations so no sync id is consumed. `replaceAll` returns changed upserts/removals and the new head.
- `memory-collection.ts`: `createMemoryCollectionBackend` with `Map<partitionKey, Partition>` and an LRU `Map` of idle retained partitions (default 128). A partition has an epoch, a `VersionedCollection`, a `Set` of live emitters, a serialized promise queue, loaded/dirty flags and eviction state. `read` loads from the source when needed under the queue; `notifyChanged` re-reads once for subscribed partitions, marks idle partitions dirty without I/O, and ignores unknown partitions. `close` detaches the source subscription and rejects later reads. Source errors are delivered to `onError` and propagated from the operation; they are not swallowed.
- `delivery.ts`: narrow sync delivery seam (`begin`, `emitForSource`, source identity, abort signal, release) plus an in-memory implementation for tests and future WebSocket binding. It owns only subscription IDs, source routing and lifetime; no relay, legacy slots, terminals or multi-host behavior.
- `handler.ts`: `handleSyncRequest` authorizes before reading/subscribing, attaches the backend subscription before the read, buffers live frames, sends the authoritative response, then relays only frames newer than the response head. It releases on abort/error, maps operational errors to envelopes, logs unexpected errors and returns generic `internal` without leaking details. A hidden live event (`projectLive` returning null) does not advance `prevSyncId`. The relay buffer is bounded by count and bytes; overflow fails the subscription into a recoverable error instead of growing without bound.
- `transaction-handler.ts`: validates/authorizes the transaction, checks the bounded idempotency cache keyed by `clientId:transactionId`, calls the domain commit callback, stores the result, and returns accepted with the committed sync id or rejected with an envelope. Same key + same canonical intent replays the stored result; same key + different intent returns `conflict`. Unexpected exceptions are logged and mapped to `internal`. The cache is an LRU (default 4,096 entries); durable idempotency is deferred to the journal-backed daemon change.
- `errors.ts`: `SyncDomainError` (code, message, retryable, domainCode?, details?) and mapping helpers. Programmer bugs remain throws at internal boundaries; only operational failures are converted to envelopes at the request boundary.

Graceful shutdown: `close()` on the collection backend detaches the source listener; delivery close releases all subscriptions and aborts signals; the transaction handler clears timers/cache; no handler operation remains pending after shutdown resolves.

### 6. Client sync engine

The core stays framework-agnostic under `packages/client/src/sync`; only the MobX adapter imports MobX.

- `reducer.ts`: immutable `SyncReducer` contract (snapshot, delta, live, optional older page).
- `collection-reducer.ts`: folds versioned items/removals into `CollectionState { items, byId, meta }`. A `WeakMap<state, ReadonlyMap<id, syncId>>` side table avoids polluting observable data; stale/duplicate changes are ignored; `compare` produces a packed ordered array; unchanged folds return the same state identity.
- `persistence.ts`: `SyncPersistence` interface and bounded memory LRU (default 64 entries). Only authoritative view state and cursor are saved; optimistic overlays are never included. Save/delete failures are propagated to the configured error reporter, not caught and discarded.
- `pending-hold.ts`: bounded FIFO of live frames with exact count and UTF-8 byte accounting (default 1,024 frames / 4 MiB). Uses a ring/index cursor rather than `Array.shift()`; consuming the head frees byte capacity for later frames. Overflow returns a failure that sends the partition into normal backoff recovery.
- `overlays.ts`: `Map<partitionKey, OverlayBucket>` where a bucket holds active overlays and rejected entries. Overlays stack; each has `apply`, optional `key`, optional `settled`; a handle exposes `commit`/`rollback`. `pending` is the set of active keys; `rejected` maps keys to `SyncErrorEnvelope` entries capped per partition (default 64, oldest evicted). A rejection removes the overlay immediately and records the envelope; a new overlay with the same key clears its old rejection; `clearRejection(key)` removes it. Committed overlays remain pending until authoritative state settles them or a causally later response passes the commit. Overlay data is never persisted.
- `backoff.ts`: retry policy (default 1,000 ms initial, 30,000 ms cap, doubling) with an injectable scheduler (`setTimeout`/`clearTimeout`/`now`). Only transient failures retry; non-retryable refusals wait for manual retry. Backoff resets on success/reconnect; teardown clears timers and prevents further requests.
- `partition.ts`: per-partition subscription/catch-up state machine. It owns subscription start, receive-response/frame handling, cursor application, complete paged catch-up, pending-hold replay, generation guards against late responses, and reconnect/disconnect transitions. Disconnect marks cached state `stale`, cancels in-flight reads/hold, and clears retry timers; reconnect restores subscriptions from the persisted/current cursor. A single in-flight catch-up per partition prevents older responses from committing over newer cursors. Catch-up loops until `hasNewer` is false and held frames are replayed in order; a stuck head frame is bounded and dropped only after repeated passes so later valid frames can proceed.
- `registry.ts`: `SyncedStoreRegistry` as a facade over `Map<partitionKey, Partition>`; opens stores, shares one entry for equal partition keys, hydrates persistence, exposes `read`, `retry`, `loadOlder`, `optimistic`, `clearRejection`, `disconnected`, `connected`, `clear`. It does not own transaction transport.
- `transactions.ts`: `SyncTransactionClient` injects a `SyncHost`, `clientId`, registry and scheduler. `submit` creates/applies an optimistic overlay if supplied, enforces a monotonic `transactionId` and sends `<prefix>.transaction.request`; accepted commits the overlay and triggers authoritative catch-up; rejected rolls back and records the structured rejection; a disconnected submit fails fast with `unavailable` and rolls back; an in-flight request with unknown outcome may resubmit the same `clientId:transactionId` after reconnect within bounded retry. No durable outbox and no offline queue: pending tracking is memory-only and is lost on client restart.
- `host.ts`: `SyncHost` request/observe seam and narrow subscription interface (`subscriptionId`, observer callbacks, `release`). Paseo's owned-subscription connection layer is not copied; a fake host in tests and the future WebSocket client implement this seam.

Transport operations are asynchronous; state transitions are guarded by a generation counter incremented on disconnect/teardown. Listeners are notified only when an observable snapshot field changes (same-set comparison for pending keys).

### 7. Optimistic and rejected state model

`SyncSnapshot<TState>` contains:

```ts
{
  status: 'loading' | 'stale' | 'ready' | 'retrying' | 'error';
  data: TState | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  error: SyncErrorEnvelope | null;
  pending: ReadonlySet<string>;
  rejected: ReadonlyMap<string, SyncErrorEnvelope>;
}
```

Status transitions: `loading` (no data), `stale` (cached data or interrupted connection), `ready` (current), `retrying` (recovery in flight), `error` (last attempt failed). A rejected transaction does not erase authoritative data; it removes the optimistic projection, records `snapshot.rejected`, and leaves the partition's authoritative status intact (or error status if the request itself failed). `data` is always authoritative plus active overlays; `pending` and `rejected` are metadata, so UI can render unconfirmed/rejected states without guessing.

### 8. MobX adapter

`packages/client/src/mobx/synced-model.ts` defines `MobxSyncedModel<TState>` (or equivalent) using `mobx` observable fields/actions/computeds and `runInAction` around store notifications. It exposes `status`, `data`, `hasOlder`, `loadingOlder`, `error`, `pending`, `rejected`, computed `isReady`/`isStale`, and actions `retry()`, `loadOlder()`, `clearRejection(key)`, `dispose()`. Snapshot objects are treated as immutable; the adapter assigns references rather than deep-copying state. Disposal unsubscribes from the store and marks disposed so late callbacks cannot mutate. It does not import React, `mobx-react`, Paseo app stores or view-model libraries. Transaction orchestration stays in the framework-agnostic transaction client; a view model may call it, but the adapter does not own transport.

### 9. Data structures and bounds

| Concern                            | Structure                                                                                                           | Bound / rule                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Partition registry (daemon/client) | `Map<partitionKey, Partition>`                                                                                      | LRU eviction of idle daemon partitions (default 128); client entries live while subscribed or cached per persistence cap. |
| Entity state                       | `Map<id, { syncId, fingerprint, value }>` in daemon; `Map<id, value>` + `WeakMap<state, Map<id, syncId>>` in client | Exact keyed lookup; immutable rebuilds on reducer changes; no dynamic keys on plain objects.                              |
| Subscribers/listeners              | `Set<emit/listener>`                                                                                                | Add/remove O(1); iterate a copied array only when notifying if mutation is possible.                                      |
| Wire DTOs                          | Fixed-shape objects/arrays                                                                                          | Never `Map`/`Set` on the wire; convert at I/O boundaries.                                                                 |
| Ordered items/pages                | Packed arrays                                                                                                       | Sort once in reducer build; no `shift`/`unshift`; page arrays copied only at boundaries.                                  |
| Pending live frames                | Bounded ring/queue with head index                                                                                  | Default 1,024 frames and 4 MiB UTF-8 framed bytes; exact byte accounting; O(1) push/consume.                              |
| Outbound transactions              | Per-partition FIFO queue (ring buffer)                                                                              | Sequential per partition to preserve optimistic order; bounded (default 64 queued); no durable offline queue.             |
| Tombstones                         | `Map<id, syncId>` insertion order                                                                                   | Default 5,000 per partition; trimming advances expiry horizon and causes snapshots for older cursors.                     |
| Persistence cache                  | Map-based LRU                                                                                                       | Default 64 partitions; only authoritative state + cursor; save/delete errors reported.                                    |
| Rejections                         | `Map<key, SyncErrorEnvelope>` per partition                                                                         | Default 64 keys; oldest evicted; clearable.                                                                               |
| Transaction idempotency            | Map-based LRU                                                                                                       | Default 4,096 `clientId:transactionId` entries in daemon.                                                                 |
| Retry scheduling                   | One timer handle per partition                                                                                      | Cleared on success/teardown/reconnect; no global unbounded timer list.                                                    |
| Reducer cache                      | `WeakMap<descriptor, reducer>` and `WeakMap<state, versions>`                                                       | No leak when partition/store state is collected.                                                                          |

Collection conversions happen at boundaries: wire objects/arrays, persistence adapters and snapshots never expose internal maps as serializable data; memory persistence may retain the in-memory state object because it is process-local, while any future disk adapter must use an explicit codec.

### 10. Refactoring and pattern decisions (`refactoring-guru-techniques`)

**Smells identified in the adapted Paseo code:**

- **Large Class** — `SyncedStoreRegistry` (1,081 lines) owns subscription lifecycle, catch-up, pending hold, overlays, persistence, backoff and request folding. It is hard to reason about race fixes and would hide new transaction logic.
- **Long Method** — `catchUp`, `fetchCatchUpPages`, `receiveFrame`, `start` and `commitOverlay` mix control flow, generation checks, queue accounting and projection. Guard clauses and extracted methods make the invariants reviewable.
- **Primitive Obsession** — Paseo passes raw `seq`/`afterSeq`/`headSeq` numbers, a raw `error: string`, and structurally identical map keys. The adaptation uses named cursor/meta/error structures and global `syncId` values; partition keys are derived through one helper.
- **Feature Envy** — `handler.ts` reaches into Paseo's delivery owner and payload shape; the live relay belongs next to the narrow delivery seam.
- **Duplicate Code / Switch Statements** — collection versus stream folding and snapshot versus changes branches repeat mode checks. Use discriminated unions, guards and reducer dispatch rather than scattered switches.
- **Data Clumps** — request options and response metadata travel together; introduce parameter objects where signatures would otherwise grow.
- **Comments as deodorant** — Paseo registry comments encode agent-timeline race history. Keep concise invariant comments; move behavior into tests.
- **Speculative Generality / Dead Code** — drop agent `wholeTurns`, Paseo resource constants, legacy compatibility, SQLite/timeline fixtures and unused session delivery features.

**Chosen refactorings (ordered):**

1. Replace wire primitives with named sync-id/cursor/meta/error types (Replace Data Value with Object, Rename Method, Introduce Parameter Object).
2. Extract a bounded `PendingFrameQueue` from the registry and replace `Array.shift`/`splice(0)` with a ring/head-index structure (Extract Class, Substitute Algorithm).
3. Extract `OptimisticOverlayStore` including pending and rejected state (Extract Class, Move Method).
4. Extract persistence LRU and error reporting (Extract Class, Separate Query from Modifier for replacement reads).
5. Extract `RetryPolicy`/scheduler and `SyncPartition` catch-up state machine; keep `SyncedStoreRegistry` as a facade (Extract Class, Extract Method, Replace Nested Conditional with Guard Clauses).
6. Extract the daemon live relay and transaction handler from the request handler (Extract Class, Move Method).
7. Add the MobX adapter above the registry (Adapter), not inside it.

**Patterns with stated forces:**

- **Observer** — daemon subscriber sets, client store listeners and MobX reactions. Force: multiple consumers of one authoritative stream without polling. Kept minimal; no event bus or global registry.
- **Strategy** — retry/backoff policy, scheduler, and per-resource reducers/page policies. Force: tests need deterministic time and future resources need different limits without branching in the partition loop. Use small interfaces/functions with defaults, not a class hierarchy per policy.
- **Adapter** — `SyncReducer`/`CollectionReducer` map wire DTOs to state; `SyncHost` and `SyncDelivery` isolate transport; domain errors map to `SyncErrorEnvelope`. Force: Paseo wire shapes, Ophinion global ids and future WebSocket/storage implementations vary independently.
- **State** — not used for the whole sync lifecycle. Status is a tagged value and transaction lifecycle is a discriminated union; behavior stays in small functions rather than one class per status. Only use State later if lifecycle transitions acquire genuinely state-specific behavior.
- **No Singleton** — `SyncSequencer`, registries, delivery and transaction handlers are injected per daemon/client composition root. Tests construct isolated instances; no module-global mutable state.

### 11. Error handling (`error-handling`)

- **Programmer bugs** (invalid internal state, missing reducer, impossible switch branch, corrupt invariant) throw normal `Error`; they are not converted to fallback behavior. The daemon request boundary logs them and returns `internal` without stack details.
- **Operational failures** are represented by `SyncDomainError` at the daemon boundary and `SyncErrorEnvelope` on the wire: malformed input (`invalid_request`), authorization (`unauthorized`), missing resource/partition (`not_found`), conflicting duplicate/domain state (`conflict`), domain refusal (`rejected` with optional `domainCode`), size limits (`too_large`), unsupported version/capability (`unsupported`), temporary unavailability (`unavailable`), timeout (`timeout`) and unexpected internal failure (`internal`). Retryability is explicit on every envelope.
- **Retry** applies only to transient failures (`unavailable`, `timeout`, transport disconnect) and uses bounded exponential backoff (default 1 s → 30 s) with reset on success/reconnect. Non-retryable refusals stop automatic retry and wait for an explicit retry. Transactions retry only with the same `clientId:transactionId` idempotency key; new transactions are not queued while disconnected.
- **No swallowing:** every catch either maps to a structured failure, propagates, or reports through an injected error reporter (`onError`/logger) with context. Persistence save/delete errors and subscription release errors are reported, not silently ignored.
- **Idempotency:** daemon transactions deduplicate by `clientId:transactionId`; repeated identical requests return the cached result; conflicting reuse returns `conflict`. Future durable storage can persist the same key in the journal-backed transaction record.
- **Cleanup/shutdown:** daemon backend `close` detaches source listeners; delivery close aborts and releases subscriptions; client `clear` releases subscriptions, clears pending holds/timers/rejections and stops retrying; MobX `dispose` unsubscribes. Process-level `uncaughtException`/`unhandledRejection` handlers belong to the future daemon entry point, not this library layer.

### 12. Toolchain and repository setup

Established once by the orchestrator before package work:

- **Runtime/package manager:** Node `>=22.20.0`, pnpm `12.30.1` via `packageManager` (unchanged).
- **TypeScript:** root `typescript` `6.0.3`, `tsconfig.base.json` unchanged in strictness (`ES2023`, `NodeNext`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`). Each of `packages/protocol`, `packages/daemon`, `packages/client` gets a `tsconfig.json` extending `../../tsconfig.base.json`: `composite: true`, `rootDir: "src"`, `outDir: "dist"`, `declaration: true`, `declarationMap: true`, `sourceMap: true`, `include: ["src"]`; daemon/client reference `packages/protocol`. Tests are included in typecheck/build output (private packages), so strict typechecking covers tests.
- **Module layout:** workspace packages import each other through package exports; protocol exposes `./sync/descriptor` (zero-Zod), `./sync`, `./sync/errors`, `./sync/transaction`; daemon exposes `./sync`; client exposes `./sync` and `./mobx`. Exports point to `dist` with `types` and `import` conditions. No path aliases or parallel resolution convention.
- **Dependencies:** `@ophinion/protocol` depends on `zod` `4.6.7`; `@ophinion/client` depends on workspace protocol and `mobx` `7.1.8`; daemon depends on workspace protocol. Root devDependencies add `vitest` `4.1.12` and `@types/node` `22.20.5`. No Paseo dependencies, relay packages, SQLite or React are added.
- **Scripts:** root `build` = `tsc -b packages/protocol packages/daemon packages/client`; root `typecheck` remains `pnpm -r --if-present run typecheck` with each package script `tsc -b`; root `test` = `pnpm run build && vitest run`; root `ci` keeps format, lint, typecheck, test and OpenSpec validation. `vitest.config.ts` includes `packages/*/src/**/*.test.ts` in Node environment. `dist/` and `*.tsbuildinfo` are already ignored.
- **Formatting/lint:** existing Prettier and ESLint/SonarJS configs apply; no new lint exceptions unless explicitly reviewed.
- **No parallel conventions:** subagents do not add their own test runner, tsconfig, build script, dependency or path mapping; they consume the orchestrator-established setup.

### 13. Test strategy

- **Protocol tests:** descriptor message types and nested args; zero-Zod runtime import for descriptor; schema round-trips for snapshots, deltas, live updates, errors and transactions; malformed/missing fields, negative/non-integer sync ids and unknown discriminator variants rejected; structural-schema check (no transform/catch/preprocess).
- **Daemon tests:** `VersionedCollection` global ids, unchanged suppression, tombstones/expiry, metadata; memory backend subscribed re-read once, idle dirty reads, races during reads, ignored unknown partitions, direct projection updates, metadata-only frames, LRU eviction/new epoch, evict-after-last-subscriber, active change callbacks, tombstone horizon, close; handler authorize-before-read/subscribe, buffering during read, hidden events without prev advance, new epoch relay, release detaches, error mapping; transaction accept/reject/duplicate/conflict/internal with bounded cache; oversized collection snapshot and stream paging limits.
- **Client tests:** shared partition subscription, immutable reducers and replay safety, persistence LRU and error reporting, cold-start stale recovery, reconnect catch-up with upserts/removals, epoch reset snapshot, capped backoff with an injected deterministic scheduler (no flaky wall-clock sleeps), non-retryable manual retry, pending-hold count/byte boundaries and recovery, catch-up races against a deferred host, stale late responses, replay ordering, overlay stacking/settle/rollback/rejected state, transaction duplicate retry/offline failure, no offline queue, and no requests after clear/teardown.
- **MobX tests:** observable status/data/pending/rejected updates observed through `autorun`/`reaction`; actions retry/loadOlder/clearRejection delegate; disposal unsubscribes and stops reactions.
- **Fixtures:** generic `TestItems` collection (with metadata) and `TestCounter`/paged stream in local test utilities; fake `SyncHost`, subscription and delivery; deterministic scheduler. No imports from Paseo or from daemon package into client tests. Each test asserts consumer-visible state/cursors/envelopes, not private fields; no tautological source-text tests. Provenance headers are checked by an explicit verification step (task checklist/`rg`), not a unit test.
- **Edge-case mapping:** empty subscription; no cursor → snapshot; expired cursor → snapshot; cursor at head → empty changes; dropped live frame → paged catch-up; epoch/reset change; complete multi-page catch-up; optimistic commit vs rollback; rejected transaction code; duplicate/stale sequence; duplicate transaction id; disconnect/reconnect; capped retry backoff; tombstone/cache cap; oversized page/snapshot; malformed/unknown wire variant; hidden live event; pending hold overflow.

### 14. License and provenance plan

- Paseo is Apache-2.0; root copyright is `Copyright (c) 2025-present Mohamed Boudra`, with third-party components excluded. This change copies no third-party Paseo components.
- Every Paseo-derived file gets a top-of-file notice retaining the upstream copyright, stating Apache-2.0 and naming the pinned commit and modification by Ophinion. Adapted tests carry the same header.
- Root `THIRD_PARTY_NOTICES.md` lists Paseo (`https://github.com/getpaseo/paseo`), version `0.22.4`, commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef`, the adapted files/directories, and the full Apache License 2.0 text (or an identical `LICENSES/Apache-2.0.txt` included in the notices). Root project `license: UNLICENSED` is unchanged; third-party notices are separate.
- No Paseo names, logos, icons, screenshots, marketing copy or brand assets are copied; package names remain `@ophinion/*`.

### 15. Risks and trade-offs

- **[Sparse global ids could be mistaken for dropped frames]** → The relay owns `prevSyncId` continuity and tests cover dropped frames, hidden events and new epochs; the client never compares raw numeric adjacency.
- **[In-memory projection/idempotency is lost on daemon restart]** → Epoch changes trigger snapshots; a durable journal-backed backend must restore epoch, sync-id high-water mark and transaction idempotency records. Documented as the next persistence boundary; not hidden as durable behavior.
- **[Refactoring the 1,081-line registry may regress race handling]** → Preserve and adapt Paseo's deferred-host race tests, generation guards and single-flight catch-up; split only along ownership boundaries listed above.
- **[Generic transaction handler has no learning-domain intent]** → The contract and handler are tested with generic fixtures; the learning-domain change supplies intent schemas and commit callbacks without changing the sync envelope.
- **[Collection snapshots are not paged]** → Bounded by configured size and fail with `too_large`; if a future graph approaches the limit, add paging as a separate protocol change rather than truncating state.
- **[Build step and extra dependencies increase CI work]** → Packages are small and private; `tsc -b` is incremental; Vitest and Zod versions match the reference and are pinned. If a lighter test runner is later preferred, the contract tests do not depend on Vitest internals beyond standard assertions/polling.
- **[MobX 7 API differences]** → Adapter uses only standard observable/action/computed primitives and is isolated behind a thin layer; tests verify observable updates and disposal.
- **[No offline sync]** → Disconnected submits fail fast and roll back; only in-memory in-flight transaction retry is allowed with idempotency. Unconfirmed overlays do not survive restart.

## Migration Plan

No existing sync data or user state is migrated. Add protocol contracts and toolchain first, then daemon and client packages in parallel (disjoint directories), then integrate and verify. Rollback is a clean revert of this change: the milestone adds no durable store or schema migration, and the in-memory backend/persistence lose only test data on revert. Future durable backends must use forward-only migrations with a snapshot before migration, per `docs/system-design.md` section 9.

## Open Questions

None block the spec, approach or task breakdown. Deferred implementation details that belong to later changes:

- Durable journal-backed recovery: how epoch, sync-id high-water mark and transaction idempotency records are restored across daemon restarts.
- WebSocket transport binding: handshake/client identity negotiation, subscription release messages, reconnect scheduling, frame limits and codecs.
- Collection paging if a future graph snapshot approaches the configured limit; this milestone returns `too_large` instead of truncating.
- Publishing/build distribution for non-private packages; this milestone uses private workspace packages and emitted `dist`.
