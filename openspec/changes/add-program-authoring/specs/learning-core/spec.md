# Spec Delta

## ADDED Requirements

### Requirement: Atomic program apply in the learning journal

The daemon SHALL record an accepted program apply as one atomic learning journal transaction that
upserts all listed concepts and replaces their prerequisite lists together with program provenance
(program identifier, content digest and application time). Replay and snapshot-plus-tail recovery
MUST rebuild the same graph, prerequisites, mastery, schedule and plan; a refused apply MUST NOT
append or change learning state.

#### Scenario: Accepted apply is one durable transaction

- **WHEN** the daemon accepts a valid program apply
- **THEN** all listed concept and prerequisite changes are committed in one journal transaction with one receipt and provenance before the acknowledgement is returned

#### Scenario: Replay rebuilds applied graph

- **WHEN** the daemon restarts or recovers from a snapshot plus journal tail after a program apply
- **THEN** the graph, prerequisites and derived plan match the state at acknowledgement

#### Scenario: Refused apply leaves journal unchanged

- **WHEN** a program apply is refused for schema, cycle, missing reference, limit or conflict reasons
- **THEN** the journal and derived state remain unchanged and the refusal is reported through the structured error contract

#### Scenario: Existing journals remain readable

- **WHEN** the daemon opens a learning journal written before program authoring existed
- **THEN** it reads and replays the existing events without dropping or misreading their state, and data from an unsupported newer schema is refused instead of guessed

### Requirement: Program apply preserves existing learning invariants

Program apply SHALL enforce the same concept identifier, text bound, prerequisite reference, cycle
and graph limit rules as other graph edits. It MUST leave concepts not named in the document
untouched, MUST preserve attempt and mastery evidence for concepts it updates, and MUST NOT record
or alter attempts as part of applying a program.

#### Scenario: Evidence survives program update

- **WHEN** a program apply updates a concept that already has attempts, mastery, stage or due schedule
- **THEN** the updated title, description, topic or prerequisites take effect while its attempts, mastery, stage and schedule stay intact

#### Scenario: Unlisted concepts and evidence stay intact

- **WHEN** a program apply lists only part of the graph
- **THEN** unlisted concepts, their prerequisite edges, attempts and mastery remain unchanged

#### Scenario: Invalid program leaves graph intact

- **WHEN** any listed concept violates an identifier, text, reference, cycle or limit invariant
- **THEN** the whole apply is refused and no listed change enters the journal or projections

#### Scenario: Apply records no attempts

- **WHEN** a valid program apply changes concepts and prerequisites
- **THEN** it appends no attempt event and changes no mastery, review schedule or plan item from evidence

### Requirement: Program transaction over sync

The daemon runtime SHALL register a program apply transaction alongside the existing learning
transactions. Accepted applies MUST publish resulting graph and plan updates through the shared
sync sequencer, rejected applies MUST return structured error envelopes, and duplicate retries of
the same caller transaction MUST apply or answer at most once; an identical reapply with unchanged
desired state MUST report no graph changes.

#### Scenario: Live update after program apply

- **WHEN** a subscribed client is connected and a program apply changes concepts or prerequisites
- **THEN** the client receives updated graph and plan state through the existing sync update contract

#### Scenario: Structured refusal envelope

- **WHEN** a program apply is rejected
- **THEN** the caller receives a structured error code, message, retryability and domain code where applicable without internal paths or stack traces

#### Scenario: Duplicate transaction retry

- **WHEN** the same caller retries the same program apply transaction id with the same content
- **THEN** the daemon returns the original acknowledgement and appends no second apply

#### Scenario: Identical reapply reports no changes

- **WHEN** a later program apply matches the live graph and prerequisites exactly
- **THEN** the daemon reports success with no graph changes and appends no duplicate concept or prerequisite mutation
