# Spec Delta

## ADDED Requirements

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
