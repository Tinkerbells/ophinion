# Spec Delta

## Purpose

Keeps reusable, reviewable questions tied to concepts so learners can practice without generating a new item on every turn.

## ADDED Requirements

### Requirement: Create and inspect versioned questions

A learner SHALL be able to create, inspect, edit and retire a manual question from chat without a model. Each revision MUST identify a current concept, supported mode, bounded prompt, expected answer or rubric, origin and revision. Sourced items MUST distinguish attributed interview or textbook material from generated variants.

#### Scenario: Manual item

- **WHEN** a learner saves a manual recall question and restarts without a provider
- **THEN** the item remains selectable for its concept and its reference stays hidden during testing

#### Scenario: Edit or retire

- **WHEN** a learner edits or retires a question used in a past session
- **THEN** future selection excludes superseded versions and past results retain their original prompt and provenance subject to source withdrawal

#### Scenario: Stale concept

- **WHEN** the linked concept is removed or materially changed
- **THEN** affected questions stop being offered until revalidated, without moving evidence to a different concept

### Requirement: One-off delivery is not publication

Within a consented, budgeted lesson a tutor SHALL be able to pose a valid new question for the current interaction without a solution preview. That question MUST remain ineligible for bank selection until separately reviewed and approved. Inspection of the solution counts as exposure across both paths.

#### Scenario: An unseen variant

- **WHEN** no suitable unseen item exists and generation is permitted
- **THEN** a checked variant can open with its criteria hidden, survives reconnect unchanged and is not offered from the reusable bank in another session

#### Scenario: Save after solving

- **WHEN** the learner reviews and explicitly saves a one-off revision
- **THEN** only that revision becomes reusable and it cannot count as unseen for this learner

#### Scenario: No consent

- **WHEN** the lesson lacks generation permission or budget
- **THEN** opening existing work, repeating a labeled question or studying manually remains possible without a model call

### Requirement: Validate proposals before use

Authorized generation SHALL produce bounded candidates linked to the requested concept and mode. Invalid, duplicate or unreviewed candidates MUST NOT silently become reusable approved questions. Generation and review never mutate learning evidence.

#### Scenario: Review new candidates

- **WHEN** a learner requests variants and accepts one preview
- **THEN** only the accepted valid item enters the reusable bank; the authoring preview never becomes an unaided test of that same answer

#### Scenario: Malformed proposal

- **WHEN** a candidate lacks a rubric, refers to another concept, embeds executable controls or repeats an existing prompt with only whitespace changes
- **THEN** it is rejected with a safe reason before selection

#### Scenario: Interrupted job

- **WHEN** generation times out, is cancelled or is retried after reconnect
- **THEN** no duplicate batch or unfinished bank candidate is served, and manual practice remains available

### Requirement: Reuse before generation

Selection SHALL respect the planned concept, supported modes, source access and the learner’s recent exposures. Prefer an eligible unseen variant to exact repetition. No automatic provider call is required to open an existing question.

#### Scenario: Several variants

- **WHEN** a previously used question and an eligible unseen alternative exist
- **THEN** the unseen alternative opens without a paid request and remains fixed through reconnect

#### Scenario: Exhausted bank

- **WHEN** no unseen item is available
- **THEN** the learner can explicitly repeat a labeled item, use ordinary recall or request a new variant with consent; an empty bank does not block learning
