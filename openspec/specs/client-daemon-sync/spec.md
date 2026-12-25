# client-daemon-sync Specification

## Purpose

Defines how clients subscribe to daemon-owned state slices, receive live updates, submit transactions with optimistic overlays, and recover from gaps or reconnects without polling or writing to the source of truth directly.

## Requirements

### Requirement: Slice subscription and live delivery

A client SHALL subscribe to a resource slice identified by the resource and its arguments. The daemon MUST authorize the slice before reading or attaching a subscription, assign a subscription identifier, send an initial snapshot or changes response, and then push updates without polling. Equal slice arguments SHALL share one daemon subscription and one client partition.

#### Scenario: Empty slice subscription

- **WHEN** a client subscribes to a slice with no items
- **THEN** the daemon returns a ready snapshot containing an empty item set and the current epoch and sync id

#### Scenario: Shared partition subscription

- **WHEN** two client handles subscribe with arguments that identify the same partition
- **THEN** the daemon receives one subscription and both handles observe the same updates

#### Scenario: Last subscriber leaves

- **WHEN** the last client handle for a partition unsubscribes
- **THEN** the daemon detaches the backend subscription and stops sending updates for it

#### Scenario: Unauthorized subscription

- **WHEN** a client requests a slice it is not allowed to read
- **THEN** the daemon returns a structured authorization error without reading the backend or creating a subscription

### Requirement: Snapshot and delta reads

The daemon SHALL answer a read with a snapshot when no cursor is supplied or the cursor cannot be served, and with a delta of changes after the cursor otherwise. A snapshot MUST carry an epoch, the head sync id it reflects, the items and metadata, and a snapshot reason. A delta MUST carry only changes newer than the supplied cursor and the head sync id; a cursor at the head SHALL produce an empty delta. A snapshot SHALL replace the client's local slice and reset its cursor.

#### Scenario: Initial read without a cursor

- **WHEN** a client reads a slice without a cursor
- **THEN** the daemon returns a snapshot with reason `no_cursor`

#### Scenario: Cursor at the head

- **WHEN** a client reads with a cursor equal to the current head sync id of the same epoch
- **THEN** the daemon returns an empty changes response with that head sync id

#### Scenario: Expired cursor

- **WHEN** a client reads with a cursor older than the daemon's retained tombstone horizon
- **THEN** the daemon returns a snapshot with reason `cursor_expired` and the client replaces its local slice

#### Scenario: Cursor from another epoch

- **WHEN** a client reads with a cursor whose epoch does not match the partition's current epoch
- **THEN** the daemon returns a snapshot with reason `epoch_changed` and the client resets its local slice

#### Scenario: Duplicate or stale sequence

- **WHEN** a delta or update carries a sync id at or before the client's applied sync id for that epoch
- **THEN** the client ignores it without changing state or moving its cursor backward

### Requirement: Global sync ids

Every committed change SHALL receive a daemon-global monotonically increasing sync id. Snapshots, deltas, live updates and transaction acknowledgements MUST carry that id.

#### Scenario: Global ordering across partitions

- **WHEN** changes commit to two different slices
- **THEN** each receives a distinct increasing sync id and its read, update and acknowledgement carry that id

#### Scenario: Snapshot head sync id

- **WHEN** the daemon serves a snapshot
- **THEN** its metadata carries the head sync id reflected by the snapshot

### Requirement: Live update continuity

Live updates MUST carry the partition epoch, the previous sync id observed by that subscriber and the update's sync id. The client SHALL apply an update only when its epoch matches and its previous sync id equals its current cursor; otherwise it treats it as a gap or reset trigger.

#### Scenario: Consecutive live updates

- **WHEN** a subscriber receives updates whose previous sync id matches its cursor in sequence
- **THEN** the client applies each update and advances its cursor to the update's sync id

#### Scenario: Dropped live frame

- **WHEN** a live update arrives with a previous sync id ahead of the client's cursor
- **THEN** the client holds or rejects the out-of-order update and starts catch-up instead of applying it

#### Scenario: Epoch change in a live update

- **WHEN** a live update carries an epoch different from the client's cursor epoch
- **THEN** the client triggers a snapshot reset for the new epoch instead of applying the frame to the old state

#### Scenario: Hidden live event

- **WHEN** the daemon filters an event out for a subscriber
- **THEN** it emits no update for that event and does not advance that subscriber's previous sync id

### Requirement: Complete gap recovery

On a gap, reconnect or stale cached view, the client SHALL request changes after its cursor and continue until the daemon reports no newer changes. The client MUST NOT report a slice ready after recovery until catch-up is complete.

#### Scenario: Multi-page catch-up

- **WHEN** a live gap occurs and the daemon has more changes than one page
- **THEN** the client requests successive pages until `hasNewer` is false and then reports the slice ready

#### Scenario: Too-large gap

- **WHEN** a client reconnects after its cursor falls outside the daemon's retained changes
- **THEN** the daemon returns a snapshot with reason `cursor_expired` and the client replaces its state and cursor

### Requirement: Bounded paged catch-up

Paged streams SHALL use bounded pages and `hasNewer` continuation. A partial page MUST NOT be presented as complete catch-up, and the daemon SHALL clamp or reject page requests above the configured maximum.

#### Scenario: Partial page is not ready

- **WHEN** the first catch-up page reports `hasNewer`
- **THEN** the client keeps recovering and requests the next page before reporting ready

#### Scenario: Oversized page request

- **WHEN** a client requests a page larger than the configured maximum
- **THEN** the daemon clamps or rejects according to the configured limit and never returns an unbounded page

### Requirement: Overlapping live frames during recovery

While a read or catch-up is in flight, the daemon SHALL buffer live frames until the authoritative response is sent and then relay only frames newer than the response head. The client SHALL hold out-of-order live frames only within bounded count and byte budgets, replay them in sync-id order after the cursor aligns, and fail into normal backoff recovery if a budget is exceeded. Frames that never become applicable SHALL be dropped without blocking later valid frames forever.

#### Scenario: Live frame during initial read

- **WHEN** a change occurs between subscription attachment and the initial response
- **THEN** the daemon includes it in the response when applicable and relays only later frames afterwards

#### Scenario: Bounded pending hold

- **WHEN** live frames accumulate beyond the configured pending frame count or byte budget during catch-up
- **THEN** the client fails the partition into bounded retry recovery instead of holding unbounded memory

### Requirement: Disconnect and reconnect

A client SHALL mark cached slices stale when the connection drops and SHALL restore subscriptions when the connection returns. A reconnected client MUST resume from its persisted cursor and catch up before reporting ready; a cold client MUST show persisted state as stale while recovering. Disconnect MUST cancel stale in-flight reads and held frames so late responses cannot overwrite newer recovery state.

#### Scenario: Reconnect with cursor

- **WHEN** a connected client loses its connection, a change happens, and the client reconnects
- **THEN** the client restores the subscription, receives a delta from its cursor, and reports ready only after applying it

#### Scenario: Cold start from persisted cache

- **WHEN** a client starts with persisted state and cursor for a slice
- **THEN** it exposes the cached state as stale, resumes from the cursor, and replaces it with the recovered state

#### Scenario: Late response after reconnect

- **WHEN** a read started before disconnect resolves after the reconnected subscription has been established
- **THEN** the client ignores the late response

### Requirement: Transaction submission and acceptance

A client change SHALL be submitted as a transaction carrying a monotonic client transaction id, client identity, target slice arguments, intent and optional base sync id. The daemon SHALL validate and authorize it, apply it at most once for that client and id, and answer accepted with the committed sync id or rejected with a structured error.

#### Scenario: Accepted transaction

- **WHEN** the daemon accepts a valid transaction
- **THEN** it records the change once, assigns a global sync id, publishes the resulting update, and returns accepted with that sync id

#### Scenario: Duplicate transaction retry

- **WHEN** a client resends the same client id and transaction id with the same intent
- **THEN** the daemon returns the original acknowledgement without applying the change twice

#### Scenario: Conflicting duplicate transaction

- **WHEN** a client reuses a transaction id with a different intent
- **THEN** the daemon rejects it with a conflict code and does not apply the new intent

### Requirement: Structured rejection envelope

Transaction rejections MUST carry a structured error with a stable code, optional domain code, human message, retryability and bounded details. Internal failures MUST be logged and returned as a generic internal error without stack traces or implementation details.

#### Scenario: Rejected transaction

- **WHEN** the daemon rejects a transaction for a validation or domain reason
- **THEN** it returns rejected with a stable code and message, marks whether retry is safe, and makes no state change

#### Scenario: Internal failure

- **WHEN** transaction handling throws an unexpected error
- **THEN** the daemon logs the internal failure and returns a generic internal error without leaking its details

### Requirement: Optimistic visibility

A client optimistic change SHALL be visible immediately as unconfirmed across all handles sharing the partition and MUST NOT be persisted or treated as authoritative. Overlays SHALL stack and roll back independently.

#### Scenario: Optimistic visibility and rollback

- **WHEN** a local optimistic change is added and then rolled back
- **THEN** it is visible while active, disappears immediately on rollback, and never appears in persisted authoritative state

#### Scenario: Stacked overlays

- **WHEN** two optimistic changes are active and one is rolled back
- **THEN** the other remains visible and pending

### Requirement: Optimistic settlement and rejected state

An accepted overlay SHALL remain until authoritative state reflects it or a causally later response confirms it. On rollback or rejection, the overlay MUST be removed immediately; a rejection MUST expose the structured reason as rejected state until cleared or superseded.

#### Scenario: Accepted overlay settles

- **WHEN** the daemon accepts a transaction and authoritative updates or catch-up reflect the change
- **THEN** the overlay is removed without flashing the pre-change state

#### Scenario: Rejected overlay

- **WHEN** the daemon rejects a transaction
- **THEN** the overlay rolls back immediately and the partition exposes the rejected state with the error code and message

### Requirement: Bounded persistence and retry

The client SHALL persist only authoritative slice state and cursors in a bounded cache, defaulting to a bounded number of most recently used partitions. Persistence failures SHALL be reported and MUST NOT be silently discarded. Transient subscription failures SHALL retry with capped exponential backoff and reset on success or reconnect; non-retryable refusals SHALL wait for explicit retry. No retry loop SHALL run after the registry or partition is disposed.

#### Scenario: Persistence cache cap

- **WHEN** more partitions are saved than the configured cache capacity
- **THEN** the least recently used persisted partition is evicted and the cache remains bounded

#### Scenario: Capped retry backoff

- **WHEN** a transient failure repeats
- **THEN** retry delays increase exponentially up to the configured maximum and reset after a success

#### Scenario: Non-retryable refusal

- **WHEN** the daemon refuses a partition with a non-retryable error
- **THEN** the client stops automatic retries and waits for a manual retry

#### Scenario: Persistence failure

- **WHEN** saving or deleting cached state fails
- **THEN** the client reports the failure through its error path while keeping live sync operational

### Requirement: No offline synchronization

Clients SHALL NOT maintain a durable offline queue or claim state is current while disconnected. New transactions submitted while disconnected SHALL fail with a retryable unavailable error and roll back their optimistic overlay. An in-flight transaction whose outcome is unknown MAY be retried with the same transaction id after reconnect, but unconfirmed overlays MUST NOT survive a client restart.

#### Scenario: Transaction while disconnected

- **WHEN** a client submits a transaction with no connection
- **THEN** it receives an unavailable error, the optimistic overlay rolls back, and no transaction is queued for later delivery

#### Scenario: Stale disconnected view

- **WHEN** the connection is down and cached data exists
- **THEN** the slice reports stale rather than ready and does not poll

### Requirement: Wire validation and compatibility

Wire schemas SHALL be structural and SHALL reject malformed payloads, missing required fields, negative or non-integer sync ids, and unknown discriminator variants instead of coercing them. Unknown optional fields on otherwise valid objects SHALL be ignored for forward compatibility. Invalid inbound messages MUST NOT mutate client or daemon sync state.

#### Scenario: Malformed payload

- **WHEN** a message is missing required sync metadata or contains a negative sync id
- **THEN** validation rejects the message and no state changes

#### Scenario: Unknown variant

- **WHEN** a message carries an unrecognized mode, direction or error-code variant
- **THEN** validation rejects it explicitly rather than guessing a fallback

### Requirement: Bounded server and client memory

The daemon and client SHALL bound long-lived sync structures: tombstones per partition, retained idle partitions, pending live-frame hold, persisted cache entries, rejected-state entries and transaction idempotency entries. Exceeding a tombstone or retention bound SHALL produce a snapshot/reset path rather than incorrect deltas. Exceeding a pending hold or transaction bound SHALL fail safely into recovery or a structured error.

#### Scenario: Tombstone bound

- **WHEN** a client cursor is older than the retained tombstones
- **THEN** the daemon answers with a snapshot instead of omitting a removal

#### Scenario: Retained partition bound

- **WHEN** more idle partitions exist than the retention limit
- **THEN** the least recently used idle partition is evicted and a later read for it starts a new epoch

### Requirement: MobX observable adapter

A thin MobX layer SHALL expose the sync engine's status, authoritative data, pending keys and rejected reasons as observable state for models and view models. The framework-agnostic sync core MUST NOT depend on MobX or React. The adapter SHALL unsubscribe and stop observing on disposal and MUST NOT mutate authoritative store state directly.

#### Scenario: Observable state updates

- **WHEN** the underlying store changes status, data, pending keys or rejected reasons
- **THEN** MobX reactions observe the change without polling

#### Scenario: Adapter disposal

- **WHEN** the adapter is disposed
- **THEN** it unsubscribes from the store and no further reactions run

### Requirement: Concurrent transaction identity

The daemon SHALL apply at most one mutation per client and transaction id across routes. Equivalent retries MUST receive the same outcome with their own request ids. A changed target, arguments, intent or base position MUST conflict.

#### Scenario: Overlapping retries

- **WHEN** two equivalent requests overlap before the first finishes
- **THEN** both receive the same committed sync id and observers see one mutation

#### Scenario: Conflicting retry

- **WHEN** a different intent or route arrives under a pending identity
- **THEN** the second request receives a conflict without changing state

#### Scenario: Pending capacity

- **WHEN** a new identity exceeds the pending limit
- **THEN** it receives a structured retryable refusal without displacing active work

### Requirement: Transaction session lifetime

A fresh client session SHALL use a new identity. Reconnects MUST retain pending identities and ignore stale responses. Invalid replies MUST trigger bounded recovery without accepting unverified state.

#### Scenario: Fresh session

- **WHEN** a restarted client submits its first change
- **THEN** it cannot collide with the previous session even if numbering restarts

#### Scenario: Late completion

- **WHEN** a prior connection completes after resubmission
- **THEN** only the current attempt may settle the change or schedule retries

#### Scenario: Malformed reply

- **WHEN** an invalid or mismatched response persists through the recovery limit
- **THEN** the caller receives an explicit unknown outcome, the overlay is removed and the partition reconciles before sending successors

#### Scenario: Disposal

- **WHEN** a client with queued and in-flight changes closes while its registry stays live
- **THEN** all pending callers settle once, their overlays disappear and no further sends occur

### Requirement: Independent transaction completion

An accepted change without a settlement predicate SHALL remain projected until authoritative catch-up confirms it. Each new transaction MUST start with the initial retry delay.

#### Scenario: Acknowledgement precedes catch-up

- **WHEN** an acceptance arrives before the updated view and an older read completes
- **THEN** the change remains visible until a later authoritative read catches up, without a rollback or double application

#### Scenario: Consecutive retries

- **WHEN** a transaction succeeds after repeated retries and its queued successor encounters a transient failure
- **THEN** the successor retries after the initial delay regardless of the previous retry count
