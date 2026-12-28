# Spec Delta

## ADDED Requirements

### Requirement: One learner confirmation per step

Across all clients the core SHALL accept at most one confirmed attempt for a learning step, bound to the current answer revision, pinned concept, mode and explicit rating. Identical retries return the recorded outcome. Conflicting or stale confirmations MUST NOT create or overwrite evidence. Existing non-step attempts remain valid.

#### Scenario: Two ratings race

- **WHEN** two clients confirm different outcomes for one step
- **THEN** one outcome wins, the other client sees the conflict and confirmed result, and the interval advances at most once

#### Scenario: Crash between stores

- **WHEN** the daemon stops after evidence becomes durable but before chat reflects confirmation
- **THEN** recovery shows the recorded outcome without another attempt or automatic client submission

#### Scenario: No durable outcome

- **WHEN** a connection is lost before confirmation is known
- **THEN** the client checks the authoritative state, never claims credit from a timeout and offers deliberate retry only if unresolved by a recorded result

#### Scenario: Stale assistance

- **WHEN** confirmation refers to an earlier answer or a replaced concept
- **THEN** the core refuses it without modifying mastery or the plan
