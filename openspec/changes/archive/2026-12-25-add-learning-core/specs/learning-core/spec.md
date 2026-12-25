# learning-core Specification

## Purpose

Defines the learning loop's daemon-owned source of truth and derived state: append-only evidence, concept prerequisites, diagnostics and attempts, mastery, spaced repetition, and the recomputed daily plan, exposed through sync transactions and projections.

## ADDED Requirements

### Requirement: Append-only learning journal

The daemon SHALL record every accepted concept-graph edit, diagnostic, and learning attempt as an immutable journal event with a monotonic journal sequence and recorded timestamp. Derived concept, mastery, schedule, and plan state MUST be recomputable from the journal plus an optional snapshot; accepting a mutation MUST NOT rewrite or remove earlier events.

#### Scenario: Accepted event is durable and ordered

- **WHEN** a client submits an accepted graph edit or attempt transaction
- **THEN** the daemon appends one journal event with the next journal sequence and timestamp, and the transaction acknowledgement is not returned before the event is appended

#### Scenario: Replay rebuilds derived state

- **WHEN** the daemon starts with an existing journal
- **THEN** concepts, prerequisites, mastery, schedules and plan are derived from the journal without requiring clients to resend transactions

#### Scenario: Snapshot plus tail recovery

- **WHEN** a valid snapshot exists at journal sequence N and the journal has events after N
- **THEN** the daemon starts from the snapshot and replays only events after N, producing the same derived state as replaying the full journal

#### Scenario: Incomplete trailing write ignored

- **WHEN** the journal ends with an incomplete or malformed trailing record from an interrupted append
- **THEN** the daemon ignores that fragment, keeps all prior events, and separates the next append so it remains readable

#### Scenario: Corrupt committed journal or newer schema refused

- **WHEN** a malformed non-trailing journal record, a sequence gap, or a newer than supported schema version is present
- **THEN** the daemon refuses to start with a clear error instead of dropping or guessing committed learning state

#### Scenario: Atomic snapshot write

- **WHEN** the daemon writes a learning snapshot
- **THEN** it writes to a temporary file and atomically replaces the snapshot path so readers never observe a partial snapshot

### Requirement: Concept graph with prerequisite integrity

The daemon SHALL support creating, updating, removing and connecting concepts with prerequisites. Concept identifiers and text fields MUST be bounded and nonblank. Prerequisite edits MUST reference existing concepts, MUST NOT include self-references, and MUST keep the prerequisite graph acyclic. Removing a concept that others depend on MUST be rejected.

#### Scenario: Create and update a concept

- **WHEN** a client submits a valid concept transaction with an identifier, title, optional description and optional topic
- **THEN** the concept is recorded in the graph, defaults its topic to `general` when omitted, and appears in the synced graph projection

#### Scenario: Missing prerequisite rejected

- **WHEN** a prerequisite update references a concept that does not exist
- **THEN** the transaction is rejected with a structured `not_found` or domain error and the graph is unchanged

#### Scenario: Cycle rejected

- **WHEN** a prerequisite update would create a direct or indirect cycle
- **THEN** the transaction is rejected with a structured `conflict` domain error and the graph is unchanged

#### Scenario: Dependent concept blocks removal

- **WHEN** a client tries to remove a concept that is referenced as a prerequisite by another concept
- **THEN** the transaction is rejected with a structured `conflict` domain error and the concept and edges remain

#### Scenario: Prerequisite edit updates derived projections

- **WHEN** an accepted prerequisite update changes which concepts are unlocked
- **THEN** the graph and plan projections publish updates to subscribed clients

### Requirement: Diagnostics and learning attempts

The daemon SHALL record diagnostic and learning-oriented attempts for existing concepts. An attempt MUST carry a concept identifier, a mode (`diagnostic`, `recall`, `explain`, or `code_reading`), and an outcome (`correct`, `partial`, or `incorrect`), with optional bounded session identifier and self-explanation. Attempts for unknown concepts MUST be rejected without changing state.

#### Scenario: Record a learning attempt

- **WHEN** a client records a valid recall attempt for an existing concept
- **THEN** the attempt is appended to the journal and updates the concept's mastery, last outcome, attempt count and review schedule

#### Scenario: Unknown concept attempt rejected

- **WHEN** a client records an attempt for a concept that is not in the graph
- **THEN** the transaction is rejected with `not_found` and no event is appended

#### Scenario: Diagnostic success removes known material

- **WHEN** a diagnostic attempt is recorded as `correct` for a concept
- **THEN** the concept is mastered by diagnostic, its dependent concepts can become unlocked, and it is not presented as a new or relearn item

#### Scenario: Diagnostic difficulty does not grant mastery

- **WHEN** a diagnostic attempt is recorded as `partial` or `incorrect`
- **THEN** the concept enters learning with immediate re-explanation required and does not unlock dependents

### Requirement: Mastery states and spaced repetition

The daemon SHALL derive mastery and review scheduling deterministically from attempt history. Mastery states MUST distinguish unseen, learning, reviewing and mastered. Correct attempts MUST advance and schedule reviews; partial or incorrect attempts MUST NOT increase intervals and MUST schedule re-explanation; diagnostic success MUST grant mastery and later failure MUST demote it.

#### Scenario: Initial unseen state

- **WHEN** a concept exists with no attempts
- **THEN** its mastery is `unseen`, attempt count is zero, and it has no due review

#### Scenario: Correct attempts advance stage and interval

- **WHEN** a concept receives consecutive correct recall/explain/code-reading attempts
- **THEN** its stage advances through the defined interval ladder, its next due time moves forward, and it becomes `mastered` at the mastery stage

#### Scenario: Partial or incorrect resets to re-explanation

- **WHEN** a concept receives a `partial` or `incorrect` attempt
- **THEN** its stage resets to the initial stage, interval does not grow, `needsReexplanation` becomes true, its due time is immediate, and mastery is `learning`

#### Scenario: Mastered concept can demote

- **WHEN** a mastered concept receives a `partial` or `incorrect` review attempt
- **THEN** it is demoted to `learning`, requires re-explanation, and is no longer treated as mastered for dependent unlocking

#### Scenario: Interval ladder is deterministic

- **WHEN** attempts produce the same stage sequence at the same timestamps
- **THEN** the derived intervals and due times are identical on replay and across client reconnects

### Requirement: Frontier and daily plan

The daemon SHALL derive which concepts are unlocked by mastered prerequisites and compute a bounded daily plan. The plan MUST prioritize immediate re-explanation items, then due reviews and new frontier concepts, MUST mix topics within each priority bucket, and MUST include the reason for each item plus unmet prerequisite information for relearn items. New concepts MUST NOT be presented before all prerequisites are mastered; the plan MUST NOT exceed its configured item bound.

#### Scenario: Frontier respects prerequisites

- **WHEN** a concept has at least one unmastered prerequisite
- **THEN** it is not offered as a new frontier item until all prerequisites are mastered

#### Scenario: Re-explanation prioritized over reviews and new concepts

- **WHEN** a concept requires re-explanation and other concepts are due for review or available as new frontier items
- **THEN** the re-explanation item appears before review and new items in the plan

#### Scenario: Due reviews and new frontier items included

- **WHEN** a scheduled concept is due and an unlocked unseen concept exists
- **THEN** both appear in the plan with distinct reasons (`review` and `new`) unless the plan bound excludes them

#### Scenario: Topics are interleaved

- **WHEN** multiple topics have due or new items in the same priority bucket
- **THEN** the bucket order takes items from different topics in turns rather than grouping one topic together

#### Scenario: Plan is bounded

- **WHEN** more eligible items exist than the configured plan limit
- **THEN** the plan contains at most the limit and reports the remaining eligible count in metadata

### Requirement: Learning projections and transactions over sync

The daemon runtime SHALL register `learning.graph` and `learning.plan` sync collections and `learning.graph` and `learning.attempts` transactions. Accepted learning mutations MUST publish live graph/plan updates through the shared daemon sync sequencer; rejections MUST use structured envelopes without internal details; duplicate transaction retries with the same client id and transaction id MUST be answered at most once.

#### Scenario: Empty learning snapshot

- **WHEN** a client subscribes to `learning.graph` or `learning.plan` before any learning events exist
- **THEN** the daemon returns an empty ready snapshot with the current epoch and sync id

#### Scenario: Live update after mutation

- **WHEN** an accepted graph or attempt transaction changes concepts or plan items
- **THEN** subscribed clients receive updated graph and plan state through the existing sync update contract

#### Scenario: Structured rejection

- **WHEN** a learning transaction is rejected for validation, prerequisite, cycle, not-found or dependent-concept reasons
- **THEN** the client receives a structured error code, message, retryability and domain code where applicable, and the journal and projections are unchanged

#### Scenario: Duplicate transaction retry

- **WHEN** the same client id and transaction id are retried with the same intent
- **THEN** the daemon returns the original acknowledgement without appending a second journal event

#### Scenario: Client learning API

- **WHEN** a client opens the learning stores and submits a valid graph or attempt transaction through the client learning helper
- **THEN** the stores update from authoritative sync state and the transaction resolves with accepted or structured rejection without direct journal access

### Requirement: Runtime ownership and shutdown

The learning core SHALL live inside the daemon runtime, initialize before the runtime starts accepting client requests, expose graph and plan projections through the runtime, and flush or close journal storage and publication work during runtime shutdown. Disabling plugins MUST NOT remove or corrupt the learning core.

#### Scenario: Runtime starts with learning core

- **WHEN** the daemon runtime starts with an empty data directory
- **THEN** the learning core initializes an empty journal-derived state and the learning resources are available to authenticated clients without plugins

#### Scenario: Graceful shutdown

- **WHEN** the runtime stops after accepted learning mutations
- **THEN** pending journal writes are flushed, snapshot/publication work is closed, and a later start replays the same learning state
