# manual-graph-editing Specification

## Purpose

Lets a learner without a model provider or plugins inspect, create, edit, link and remove concepts in the daemon-owned learning graph while staying connected to the shared learning session.

## Requirements

### Requirement: Shared explicit learning connection

Graph SHALL use the same explicit, session-only daemon connection as Practice and Placement. Opening a learning destination MUST NOT connect automatically, and connecting from one destination MUST make the confirmed graph and plan available to all of them.

#### Scenario: Connect from Graph

- **WHEN** a learner opens Graph while disconnected and connects with a valid endpoint and token
- **THEN** the Graph loads the daemon's confirmed graph and switching to Practice or Placement keeps the same connection without another handshake

#### Scenario: Disconnect with pending work

- **WHEN** a learner requests disconnect or a replacement connection while a graph write is pending
- **THEN** the request is refused with a safe explanation and the pending write is not silently forgotten

#### Scenario: Credentials stay in memory

- **WHEN** a learner enters a token to connect
- **THEN** the token is cleared from the form after handoff and never appears in navigation, saved preferences, DOM diagnostics or logs

### Requirement: Browse the confirmed graph

Graph SHALL present the daemon's confirmed concepts grouped by topic with each concept's current mastery and prerequisites, distinguishing loading, failed and empty states. Live authoritative updates MUST update the list without overwriting an unsaved edit.

#### Scenario: Empty graph

- **WHEN** a connected learner opens Graph on a daemon with no concepts
- **THEN** Graph explains that the graph is empty and offers to create the first concept

#### Scenario: Live graph update

- **WHEN** another client adds or changes a concept while the learner has an unsaved edit open
- **THEN** the list reflects the confirmed graph and the unsaved edit values remain intact

### Requirement: Create and edit concepts

Graph SHALL let a learner create a concept with a nonblank bounded title, optional description and optional topic defaulting to `general`, and edit an existing concept without changing its identity. A create or edit MUST submit at most one write at a time, preserve entered values on refusal and claim inclusion only after a confirmed authoritative read.

#### Scenario: Create and confirm

- **WHEN** a learner saves a valid new concept
- **THEN** duplicate save actions are disabled while the write is pending and the concept appears in the graph only after the daemon confirms it

#### Scenario: Edit preserves identity

- **WHEN** a learner edits an existing concept's title, description or topic and saves
- **THEN** the concept keeps its identifier, prerequisites and attempt history while showing the updated values

#### Scenario: Refused or uncertain save

- **WHEN** the daemon refuses a save or the connection closes before acknowledgement
- **THEN** the entered values and stable concept identity remain available with a safe explanation, and the learner can refresh to reconcile before retrying

### Requirement: Prerequisites remain valid

Graph SHALL let a learner choose existing concepts other than the concept itself as prerequisites. Missing, self-referencing and cyclic links MUST be rejected with a safe explanation, and a concept that others depend on MUST NOT be removed while those dependents remain.

#### Scenario: Cycle rejected

- **WHEN** a learner links prerequisites that would create a direct or indirect cycle
- **THEN** the daemon refuses the write, the graph is unchanged and Graph explains the conflict while keeping the chosen values

#### Scenario: Remove with dependents refused

- **WHEN** a learner asks to remove a concept that another concept lists as a prerequisite
- **THEN** removal is refused, the concept and links remain and Graph explains that dependent links must be removed first

#### Scenario: Accepted prerequisites publish

- **WHEN** a learner saves valid prerequisite links
- **THEN** the confirmed graph and plan reflect the new links after refresh

### Requirement: Confirmed concept removal

Removing a concept SHALL require explicit confirmation, MUST submit at most one write and MUST remove the concept locally only after the daemon confirms it. An uncertain removal MUST reconcile from the graph before offering another attempt.

#### Scenario: Confirm removal

- **WHEN** a learner confirms removal of an unblocked concept
- **THEN** the concept disappears from the confirmed graph after acceptance and any unsaved edit for it is cleared

#### Scenario: Cancelled or refused removal

- **WHEN** a learner cancels confirmation or the daemon refuses removal
- **THEN** the concept remains in the graph and no removal is recorded
