# Spec Delta

## Purpose

Defines declarative program documents and their validation, check, atomic apply, provenance and
export behavior so agents and learners can author a concept graph through the core without direct
state access.

## ADDED Requirements

### Requirement: Versioned declarative program document

A program document SHALL be a versioned declarative file describing a self-contained concept graph:
stable concept identifiers, nonblank titles, optional descriptions and topics, and prerequisite
references within the same document. Documents MUST be bounded in size and concept count, MUST
reject unsupported schema versions, duplicate identifiers, unresolved references and cyclic
prerequisites, and MUST NOT contain attempts, mastery, schedules or plan state.

#### Scenario: Valid program document accepted

- **WHEN** a document declares a supported schema version and concepts with unique identifiers, unique prerequisite references and valid titles
- **THEN** validation accepts the document as a program definition

#### Scenario: Malformed document rejected with location

- **WHEN** a document has a missing required field, blank identifier or title, duplicate identifier or unsupported schema version
- **THEN** validation rejects it with a stable error code, a message and the offending document location

#### Scenario: Invalid prerequisite graph rejected

- **WHEN** a concept references an identifier absent from the document, lists itself or participates in a prerequisite cycle
- **THEN** validation rejects the document and identifies the offending concept and reference

#### Scenario: Evidence is not authorable

- **WHEN** a document contains attempt, mastery, schedule or plan fields
- **THEN** validation rejects the document rather than accepting or ignoring those fields

#### Scenario: Oversized document rejected

- **WHEN** a document exceeds the configured byte or concept limit
- **THEN** validation rejects it before any state is read or changed

### Requirement: Offline program lint

The CLI SHALL validate a program document's syntax, schema, identifiers, prerequisite references,
cycles and bounds without contacting the daemon, and MUST report every detected error with a stable
machine-readable code and document location.

#### Scenario: Valid document lints without a daemon

- **WHEN** an agent runs lint for a valid document while no daemon is running
- **THEN** lint succeeds with no errors and does not require an endpoint or credential

#### Scenario: All local errors reported

- **WHEN** a document contains several independent structural or prerequisite errors
- **THEN** lint reports each error with its location and exits with the validation failure status

### Requirement: Check against the live graph

Program check SHALL compare a valid document with the daemon's current concept graph without
mutating the journal, concepts, mastery, schedules or plan. It MUST report each concept as new,
unchanged or changed, prerequisite changes, and any integrity or limit violation, and MUST require
an authenticated reachable daemon.

#### Scenario: Check reports planned changes

- **WHEN** a valid document contains new concepts, an existing concept with a changed title and a changed prerequisite list
- **THEN** check reports one new concept, the field and prerequisite changes for the existing concept, and an unchanged concept where applicable

#### Scenario: Check does not mutate state

- **WHEN** check runs against a live graph
- **THEN** the journal, graph projection, mastery, schedule and plan remain unchanged

#### Scenario: Check requires a daemon

- **WHEN** check cannot reach or authenticate to the daemon
- **THEN** check fails with a clear unavailable or unauthorized result and does not print an empty diff

#### Scenario: Check reports integrity conflict

- **WHEN** applying the document would exceed graph limits or violate prerequisite or graph rules
- **THEN** check reports the conflict before apply and identifies the concept involved

### Requirement: Atomic program apply

Program apply SHALL validate the document against the live graph and record all concept upserts and
prerequisite replacements in one atomic learning transaction. It MUST leave concepts not named in
the document and all attempts, mastery, schedules and plans untouched, MUST leave the graph
unchanged on any refusal, and MUST publish resulting graph and plan updates to subscribers.

#### Scenario: New program creates concepts and prerequisites

- **WHEN** a valid document is applied to an empty or populated graph
- **THEN** all listed concepts and prerequisite edges are recorded together and appear in the graph and plan projections

#### Scenario: Existing concepts update as a whole

- **WHEN** a document lists a concept that already exists with changed title, description, topic or prerequisites
- **THEN** the listed fields and prerequisite list are replaced from the document while learning evidence is preserved

#### Scenario: Unlisted concepts survive

- **WHEN** a document is applied to a graph containing concepts absent from the document
- **THEN** those concepts, their prerequisites and their evidence remain unchanged

#### Scenario: Refusal leaves graph unchanged

- **WHEN** apply is refused for validation, cycle, missing reference, limit or conflict reasons
- **THEN** no listed concept or prerequisite change is recorded and the existing graph remains unchanged

#### Scenario: Unlocked dependents update live

- **WHEN** an applied prerequisite change unlocks another concept in the plan
- **THEN** subscribed clients receive updated graph and plan state through the existing sync updates

### Requirement: Program provenance and retry safety

Each graph-changing program apply SHALL record provenance in the learning journal containing the
program identifier, content digest and application time. Provenance MUST survive restart, replay and
backup, MUST NOT contain secrets, and resubmitting the same transaction MUST NOT apply it twice.

#### Scenario: Provenance is recorded and restored

- **WHEN** a program is applied, the daemon restarts and the journal is replayed
- **THEN** the applied provenance is still reported by history inspection after replay

#### Scenario: Duplicate delivery applies once

- **WHEN** the same apply transaction is delivered or retried more than once
- **THEN** the graph records the change once and the original outcome is returned

#### Scenario: Repeating an identical apply changes nothing

- **WHEN** a valid document whose graph and prerequisites already match the live graph is applied again
- **THEN** apply reports no graph changes and appends no duplicate concept or prerequisite mutation

### Requirement: Deterministic graph export

Program export SHALL produce a valid versioned program document from the current concept graph with
deterministic ordering, including every concept and all prerequisite edges, and MUST exclude
attempts, mastery, schedules and plan state without mutating learning state.

#### Scenario: Export current graph

- **WHEN** export runs against a populated graph
- **THEN** the output is a valid program document containing every concept, its fields and its prerequisite references

#### Scenario: Export round-trips without changes

- **WHEN** an exported document is checked or applied against the same graph
- **THEN** check reports no changes and apply reports no mutations

#### Scenario: Empty graph export

- **WHEN** export runs against a graph with no concepts
- **THEN** it produces a valid empty program document and succeeds

#### Scenario: Export is read-only

- **WHEN** export runs against a live daemon
- **THEN** the journal, graph, mastery, schedule and plan remain unchanged

### Requirement: Agent authoring guidance

The distribution SHALL include authoring guidance documenting the program schema, the
lint → check → apply workflow and the rule that all changes go through the CLI. The guidance MUST
forbid agents from reading or writing daemon data files directly and MUST instruct them to stop and
report validation or refusal errors instead of bypassing them.

#### Scenario: Agent creates a program from guidance

- **WHEN** an agent with shell access and the CLI follows the authoring guidance for a goal
- **THEN** it writes a program document, lints and checks it, applies it through the CLI and reports the result

#### Scenario: Guidance forbids direct state access

- **WHEN** the authoring guidance is inspected
- **THEN** it contains no instruction to edit the journal, database, token or runtime files directly and directs recovery from errors to corrected validation and apply calls
