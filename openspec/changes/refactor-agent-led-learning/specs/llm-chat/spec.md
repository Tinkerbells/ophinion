# Spec Delta

## ADDED Requirements

### Requirement: Durable requests for learner input

An authorized assistant reply SHALL be able to leave one pending request for the active step without a running inference task. The conversation MUST preserve its order, origin, revision, submitted work and resolution across paging, reloads, restart and reconnection. Viewing history never dispatches a model request.

#### Scenario: Release capacity while waiting

- **WHEN** a question commits on a provider with one available slot
- **THEN** another session can use the slot immediately and reopening the first conversation restores the same unanswered question

#### Scenario: Stop or fork

- **WHEN** a reply is stopped before commitment or a pending question is copied to a fork
- **THEN** neither partial content nor the copied question can accept submissions, and an existing original request is unaffected

### Requirement: Resume from a committed learner response

Only the matching learner submission SHALL resolve a request and supply its bounded result to the tutor. Each authorized continuation MUST respect the current session, approved model, permissions and budget. Submission and paid inference are distinct outcomes. Repeated delivery MUST NOT cause a second answer or paid continuation.

#### Scenario: Concurrent answers

- **WHEN** two clients answer the same revision differently or a client repeats a submission after losing its acknowledgement
- **THEN** only the first accepted response resolves that revision; the replay returns the same result and the conflict shows the current state without destroying local work

#### Scenario: Uncertain delivery

- **WHEN** the daemon restarts after saving an answer but cannot establish whether a provider already received the continuation
- **THEN** it restores the answer, reconciles existing work and requires explicit retry before any uncertain repeat charge

#### Scenario: Late output

- **WHEN** the learner revises, skips or confirms, or authorization changes while a continuation runs
- **THEN** an obsolete reply cannot activate a new question, disclose hidden content or confirm an outcome
