# durable-commits Specification

## Purpose

Preserve local learning history and transaction outcomes across daemon failure and recovery.

## Requirements

### Requirement: Atomic local acceptance

A durable mutation SHALL commit its identity, content binding, domain effect, outcome and sync id together. No success or authoritative update MAY precede durability. Recovery MUST restore committed state and monotonic positions before serving clients.

#### Scenario: Interrupted write

- **WHEN** the daemon stops before commit
- **THEN** no partial effect or successful acknowledgement survives and the same request can be retried

#### Scenario: Lost acknowledgement

- **WHEN** the daemon stops after commit but before acknowledgement
- **THEN** retry returns the original sync id and only one effect is visible

#### Scenario: Replay after eviction

- **WHEN** a completed response leaves memory and the client retries
- **THEN** the original outcome is recovered or an expired identity is explicitly refused without another write

#### Scenario: Changed content

- **WHEN** a retained identity is retried with different content after restart
- **THEN** a conflict is returned without changing the journal

### Requirement: Restorable commit history

A backup SHALL restore domain history and replay evidence to the same committed boundary. Unsupported versions MUST fail before mutation.

#### Scenario: Restore on a clean installation

- **WHEN** a consistent backup is imported without the original working directory
- **THEN** history, positions and duplicate outcomes agree through the backup boundary

#### Scenario: Failed upgrade

- **WHEN** an upgrade cannot complete
- **THEN** the previous version can resume from the pre-upgrade snapshot and matching journal without partial migration

### Requirement: Learning history continuity

Upgrading SHALL preserve existing attempts and derived state. A projection failure after commit MUST NOT substitute an unrelated sync position for the committed one.

#### Scenario: Existing history

- **WHEN** a journal from before durable transaction receipts is upgraded
- **THEN** its historical attempts retain their original ordering and timestamps without fabricated retry identities

#### Scenario: Publication fails after append

- **WHEN** a learning mutation commits but publishing the plan fails
- **THEN** retry resolves to its own committed position, the graph and plan converge through recovery and no attempt is duplicated
