# Spec Delta

## Purpose

Limits what a tutor can learn and propose in the current conversation, independent of how the selected provider invokes tools.

## ADDED Requirements

### Requirement: Least privilege per conversation

A chat task SHALL receive only explicitly authorized tutoring operations for its session: bounded plan, progress, concept and current-step reads, eligible presentation, assessment proposal and separately consented program generation. No tutor grant implies graph editing, program application, evidence submission, shell, files, web, unrelated tools or general owner access.

#### Scenario: Scope escalation

- **WHEN** a provider requests another session, graph export, a direct write or an undeclared tool
- **THEN** the request is refused without disclosing data, a credential or a side effect

#### Scenario: Revocation

- **WHEN** access is revoked, denied or the task ends
- **THEN** further calls are refused and direct study actions remain available

#### Scenario: Unsupported provider

- **WHEN** a provider cannot enforce a tutor-only tool set
- **THEN** it receives no tools or elevated privileges; ordinary chat and direct controls remain available with a clear reason

### Requirement: Grounded and bounded reads

Reads MUST use current authoritative state, distinguish locked, eligible, due and relearn items and report truncation. Hidden references, solution keys, raw records and unsent drafts MUST be excluded from all tutoring paths. Only explicitly released teaching content for the current phase may be supplied.

#### Scenario: Concealed solution

- **WHEN** a test is active and the tutor requests context via concept, history, progress or another tool
- **THEN** the service excludes concealed answers and denies alternate export paths; a deliberate reveal applies only to the current step

#### Scenario: Progress request

- **WHEN** a learner asks where they are struggling
- **THEN** the tutor can cite confirmed weak concepts, unmet prerequisites and reasons with a clear distinction between recorded facts and suggestions

### Requirement: Validated turn effects

Only a validated request for the current session, step and revision SHALL produce a trusted entry. Presenting the same step twice in one turn MUST yield one card. Uncommitted presentation and assessment suggestions MUST be discarded on cancellation or failure. A program request requires learner authorization distinct from generation output.

#### Scenario: Competing presentations

- **WHEN** the tutor requests another card while an unanswered step exists
- **THEN** the transcript links back to the existing step and offers explicit resolution rather than replacing it

#### Scenario: Forged action

- **WHEN** a model prints card markup, a grade or a claim that a concept is mastered
- **THEN** the text creates no controls, completed state or credit

#### Scenario: Stop before commit

- **WHEN** a task stops after requesting a card but before committing its response
- **THEN** no proposed card is activated, even if stopped text is retained; already confirmed evidence is unaffected

### Requirement: Permission and cost boundaries

Every tool path MUST obey the same consent, call count, timeout, cancellation, budget and audit limits. Failures SHALL distinguish denial, unavailability, timeouts and exhaustion without exposing private data.

#### Scenario: Permission denied

- **WHEN** the learner refuses a pending request
- **THEN** the action does not execute, the tutor receives a safe refusal and the learner can continue manually

#### Scenario: Budget or call limit

- **WHEN** a continuation would exceed the allowed spend or tool count
- **THEN** the task stops with the relevant reason and a manual next action; no new paid continuation starts

#### Scenario: Safe audit

- **WHEN** a task completes or fails
- **THEN** auditing identifies operation, decision, time and outcome without learner content, hidden references, credentials or raw provider payloads
