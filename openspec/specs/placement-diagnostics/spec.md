# placement-diagnostics Specification

## Purpose

Lets a learner without a model provider or plugins self-assess existing concepts as known, partial or unknown so diagnostic evidence masters known material and schedules re-explanation for gaps.

## Requirements

### Requirement: Select and inspect placement concepts

Placement SHALL use the shared session-only learning connection and list confirmed concepts grouped by topic with their current mastery. Opening Placement or selecting a concept MUST NOT record an attempt, and the concept reference MUST remain hidden until requested.

#### Scenario: Select without recording

- **WHEN** a connected learner opens Placement and selects a concept, then leaves without assessing it
- **THEN** no attempt is recorded and the graph and plan remain unchanged

#### Scenario: Reveal reference

- **WHEN** a learner requests the concept reference during placement
- **THEN** the reference becomes visible while any explanation remains editable, a missing reference is identified and revealing records no attempt

### Requirement: Explicit self-assessment required

A placement submission SHALL require an explicit `correct`, `partial` or `incorrect` self-assessment and allow an optional bounded self-explanation. Submission MUST keep the selected concept stable and preserve drafts on refusal or uncertainty.

#### Scenario: Missing assessment

- **WHEN** a learner tries to submit a placement without choosing an assessment
- **THEN** no write is sent and Placement explains that an assessment is required while keeping entered text

#### Scenario: Blank concept state

- **WHEN** a connected learner opens Placement on an empty or unavailable graph
- **THEN** Placement distinguishes empty and failure states with a safe next step instead of inventing concepts

### Requirement: One confirmed diagnostic attempt

Each placement submission MUST produce at most one recorded diagnostic attempt. Correct placement MUST be recorded as mastered by diagnostic, partial or incorrect placement MUST enter learning with re-explanation, and no plan or mastery credit may be shown before refreshed authoritative data arrives.

#### Scenario: Correct placement grants mastery

- **WHEN** a learner submits a diagnostic assessment of correct for an existing concept
- **THEN** one diagnostic attempt is recorded, the concept shows mastery by diagnostic after refresh and dependent unlock or plan state reflects the confirmed graph

#### Scenario: Partial or incorrect placement schedules relearning

- **WHEN** a learner submits a diagnostic assessment of partial or incorrect
- **THEN** one diagnostic attempt is recorded, the concept shows learning with re-explanation required after refresh and it does not unlock dependent concepts

#### Scenario: Duplicate action and lost acknowledgement

- **WHEN** a learner submits twice while saving or reconnects after the daemon recorded the attempt before confirmation arrived
- **THEN** only one diagnostic attempt with the original assessment is recorded and Placement refreshes progress without creating a second attempt

#### Scenario: Concept becomes unavailable

- **WHEN** the pinned concept is removed from the graph before submission
- **THEN** Placement preserves the draft separately and offers a return to the concepts list without submitting for a replacement

### Requirement: Confirmed result and next action

After a confirmed placement attempt Placement SHALL show the recorded outcome and refreshed progress with explicit next actions to diagnose another concept or return to the concepts list. It MUST NOT submit another attempt automatically.

#### Scenario: Continue placement

- **WHEN** a learner finishes a confirmed placement and chooses to diagnose another concept
- **THEN** Placement returns to the concepts list with updated mastery and records no further attempt until the next explicit submission
