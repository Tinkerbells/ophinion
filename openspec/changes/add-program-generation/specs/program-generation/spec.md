# Spec Delta

## Purpose

Provide durable, reviewable AI generation of learning program documents from a goal, pasted
material or an active chat session, using the shared program contract and explicit confirmation
before changing the learner's graph.

## ADDED Requirements

### Requirement: Generation requests use bounded goal, material or chat sources

The system SHALL accept program generation requests with exactly one source: a goal description, a
material text excerpt, or an existing chat session. A request MAY include additional instructions,
an optional model route, an idempotency key and bounded budget and deadline limits. Text inputs
MUST be bounded before queueing, secrets MUST be redacted before storage or provider use, and
invalid, missing or unknown fields MUST be rejected without creating a queued provider call.

#### Scenario: Goal generation request is accepted

- **WHEN** an authorized local caller submits a bounded goal description with an idempotency key and a future deadline
- **THEN** a durable generation record is created and generation is queued without changing the concept graph

#### Scenario: Chat source requires an existing session

- **WHEN** a request names a chat session id and that session exists
- **THEN** generation uses the session goal and bounded recent conversation as source context
- **AND** when the named chat session does not exist the request fails with `not_found` without queueing a provider call

#### Scenario: Material input is bounded and redacted

- **WHEN** a material text exceeds the accepted input bound or contains a configured secret
- **THEN** the request is either refused for oversize input or stored and sent only after redaction, with no secret in the generation record, error or log

#### Scenario: Malformed request is rejected before queueing

- **WHEN** a request has no source, more than one source, a blank instruction, an invalid budget or an unknown field
- **THEN** submission fails with `invalid_request` and no generation record or provider call is created

### Requirement: Generation records survive restarts and expose an explicit lifecycle

Each generation SHALL be a durable record with an identifier, source metadata, status, attempt
count, timestamps and optional document or error. Statuses SHALL be `queued`, `running`, `ready`,
`failed`, `cancelled`, `applied` and `rejected`. Records MUST persist across restarts, reconcile
active gateway tasks and fail interrupted submissions explicitly. Retrieval by id and newest-first
bounded listing MUST be supported.

#### Scenario: Active generation resumes after restart

- **WHEN** the daemon restarts while a generation task is queued or running
- **THEN** the generation record remains known and subsequent reads reconcile it with the resumed or terminal task outcome without resubmission

#### Scenario: Interrupted submission fails explicitly

- **WHEN** a generation record exists without an attached task after restart and no matching task record can be found
- **THEN** the record becomes `failed` with an explicit interrupted-submission error

#### Scenario: Completed proposal remains available

- **WHEN** a ready generation is read after a restart or by another authorized local client
- **THEN** the same generation identifier, status, validated program document and current graph diff are returned

### Requirement: Generation is a bounded structured-output task

Generation SHALL run as a durable LLM gateway task with purpose `program-generation`, the shared
program response schema, bounded deadline and budget and no required tool grants. A successful
response MUST pass shared semantic validation before becoming ready; at most one repair task with
diagnostics is allowed. Raw provider bodies, prompts, secrets and stack traces MUST NOT be exposed.
The prompt MUST describe the program rules and include bounded current graph context.

#### Scenario: Valid structured output becomes a ready proposal

- **WHEN** the generation task returns a response matching the program document schema and semantic validation
- **THEN** the generation becomes `ready` with the validated document and a diff against the live graph

#### Scenario: Semantic validation failure gets one repair

- **WHEN** the model returns a document with a prerequisite cycle, unresolved prerequisite or other semantic validation error and the repair attempt has not been used
- **THEN** the system queues one bounded repair task with the validation diagnostics and returns a ready proposal or a failed record after that attempt

#### Scenario: Provider or budget failure is explicit

- **WHEN** no compatible provider is configured, the task exceeds its deadline or budget, or the provider fails terminally
- **THEN** the generation becomes `failed` with a stable bounded error and manual learning remains usable

#### Scenario: Cancellation stops work

- **WHEN** an authorized caller cancels a queued or running generation
- **THEN** the associated gateway task is cancelled, the generation becomes `cancelled` and no proposal is offered for apply

### Requirement: Applying a proposal requires explicit confirmation and preserves graph invariants

A generation MUST NOT modify the graph automatically. Applying a ready generation SHALL use the
atomic learning program transaction, preserve unlisted concepts and evidence, record provenance
and publish live graph/plan updates. Graph refusal keeps it ready; duplicate apply returns the
existing applied outcome. Only ready generations may be applied; reject and cancel follow explicit
transitions and invalid transitions MUST fail with `conflict`.

#### Scenario: Ready proposal is applied atomically

- **WHEN** an authorized caller applies a ready generation
- **THEN** the validated program is committed as one program apply transaction, the generation becomes `applied` with its applied sync position and graph/plan updates are published

#### Scenario: Graph refusal keeps the proposal reviewable

- **WHEN** applying a ready generation is refused by graph validation or limits
- **THEN** the generation stays `ready`, the refusal error is returned and no partial graph change occurs

#### Scenario: Duplicate apply is idempotent

- **WHEN** an already applied generation is applied again by the same caller
- **THEN** the existing applied status and sync position are returned and no second program event is appended

#### Scenario: Reject and invalid transitions

- **WHEN** a caller rejects a ready generation or cancels an active one
- **THEN** the record transitions to `rejected` or `cancelled` respectively
- **AND** applying a `rejected`, `cancelled`, `failed` or `queued` generation fails with `conflict`

### Requirement: Generation submission is idempotent per caller

Repeated submission with the same caller, idempotency key and identical payload SHALL return the
same generation record without invoking a provider again. Reusing the same key with a different
payload MUST fail with `conflict`. Different callers MAY use the same idempotency key
independently.

#### Scenario: Identical retry returns the same generation

- **WHEN** the same caller repeats a generation request with the same idempotency key and payload
- **THEN** the existing generation identifier and current state are returned and no second task is submitted

#### Scenario: Reused key with different payload conflicts

- **WHEN** a caller reuses an idempotency key with a different source, instruction or route
- **THEN** submission fails with `conflict` and the existing generation is unchanged
