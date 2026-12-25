# Spec Delta

## ADDED Requirements

### Requirement: Provider streaming capabilities

Each provider configuration SHALL report whether its stream carries incremental assistant text and whether it carries displayable reasoning, based on the adapter's real protocol and configuration. A provider that neither requests nor receives incremental content MUST report no streaming support, and an adapter that receives hidden reasoning it does not display MUST report no displayable reasoning support.

#### Scenario: Streaming model API provider

- **WHEN** a model API provider is configured with streaming enabled
- **THEN** its capabilities report incremental assistant text and, when its wire stream carries reasoning content, displayable reasoning

#### Scenario: Final-only harness

- **WHEN** a harness adapter's invocation returns only completed messages or completed items
- **THEN** its capabilities report no incremental assistant text and its tasks still succeed with final-only results

#### Scenario: Hidden reasoning stays hidden

- **WHEN** a provider stream contains reasoning that the adapter does not treat as displayable for the user
- **THEN** its capabilities report no displayable reasoning and no reasoning content is emitted for the task

### Requirement: Incremental task content observation

The owner of a running task SHALL observe its live content as ordered assistant text and displayable reasoning updates until the task becomes terminal; other callers MUST be refused. Observation SHALL begin with a snapshot of content already produced and use a monotonic cursor so missed updates recover without gaps, and a slow or absent subscriber MUST NOT block task execution.

#### Scenario: Live content arrives in order

- **WHEN** an authorized owner observes a running streaming task and the provider emits assistant text and reasoning
- **THEN** the owner receives the updates in emission order with increasing cursors and distinct kinds for text and reasoning

#### Scenario: Late subscriber sees content produced so far

- **WHEN** the owner starts observing after the task has already produced assistant text or reasoning
- **THEN** the initial snapshot contains that accumulated content and later updates continue after it without duplication

#### Scenario: Missed updates recover without gaps

- **WHEN** a subscriber misses one or more streamed updates and resumes from an earlier cursor
- **THEN** the daemon supplies the accumulated content or the missing updates so the subscriber converges without gaps or duplicates

#### Scenario: Terminal result is authoritative

- **WHEN** a task that streamed assistant text succeeds
- **THEN** its terminal result text matches the accumulated assistant text and the task result omits reasoning content

#### Scenario: New attempt resets live content

- **WHEN** a task retries after a failed attempt or falls back to another provider before producing output
- **THEN** content buffered from the failed or abandoned attempt is discarded and observers receive only the new attempt's content

#### Scenario: Non-owner observation is refused

- **WHEN** a caller that does not own the task tries to observe its live content
- **THEN** the daemon refuses the subscription and reveals no task content

### Requirement: Bounded private live content

Live task content SHALL be transient: it MUST NOT be written to task records, structured outcome events, durable storage or logs, and it MUST be redacted under the same secret rules as other provider content. Per-task live buffers and update rates MUST be bounded, and terminal or cancelled tasks MUST release their live state.

#### Scenario: Finished task releases live state

- **WHEN** a task reaches a terminal state or is cancelled
- **THEN** its live buffer and active observers are released and no further content updates are delivered

#### Scenario: Backpressure does not grow memory without bound

- **WHEN** a subscriber falls behind while a task produces content faster than it consumes
- **THEN** the daemon keeps a bounded buffer and recovers the subscriber from a snapshot instead of retaining unbounded history

#### Scenario: Secrets and records stay clean

- **WHEN** provider output contains a configured secret and a task completes
- **THEN** the secret is redacted from live updates and does not appear in the task record, outcome events or logs

#### Scenario: Reasoning is not persisted

- **WHEN** a task streams displayable reasoning and succeeds
- **THEN** the task record and its terminal result contain no reasoning content
