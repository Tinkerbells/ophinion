# Spec Delta

## Purpose

Give learners a way to practice from their own plan and record recall evidence without a model provider or plugins.

## ADDED Requirements

### Requirement: Explicit practice connection

Manual practice SHALL be reachable in the conversation workspace without a prior message, model or plugin. Web and native clients MUST connect only on explicit request; desktop uses the shared bridge. Credentials MUST stay in memory and never appear in navigation, diagnostics or saved preferences.

#### Scenario: Connect without a model

- **WHEN** a learner connects to an authorized daemon with plugins disabled and no models configured
- **THEN** Practice shows the learner's current plan or its empty state and preserves any unsent chat draft

#### Scenario: Connection refused

- **WHEN** authentication fails or the endpoint is unavailable
- **THEN** the learner can correct the connection without seeing a secret or an invented empty plan

### Requirement: Start from the current plan

Practice SHALL distinguish a missing graph from a plan with no eligible items and present the daemon's order and reasons without inventing work.

#### Scenario: First concept

- **WHEN** a learner with an empty graph enters a nonblank title and optional reference and saves it
- **THEN** the concept becomes selectable only after confirmation and inclusion in the plan
- **AND** a refused save preserves the entered values and explains how to correct them

#### Scenario: Nothing due

- **WHEN** the graph contains concepts but the plan is empty
- **THEN** Practice explains that nothing is available now and offers refresh without recording evidence

### Requirement: Recall and self-assessment

Practice SHALL keep the selected concept stable during recall, hide the reference until requested and require a nonblank explanation and an explicit correct, partial or incorrect self-assessment before submission.

#### Scenario: Reveal and assess

- **WHEN** a learner writes an explanation and reveals the reference
- **THEN** the explanation remains visible and editable, a missing reference is identified, and revealing or leaving alone records no attempt

#### Scenario: Plan changes during recall

- **WHEN** the selected concept becomes unavailable before submission
- **THEN** Practice keeps the draft separate from other concepts and offers a return to the plan without submitting it for a replacement

### Requirement: Confirmed practice progress

One submission MUST produce at most one recorded attempt. Practice SHALL distinguish pending, refused and confirmed work and show the next recommendation only from refreshed authoritative data.

#### Scenario: Duplicate action and lost acknowledgement

- **WHEN** a learner submits twice while saving and reconnects after the daemon recorded the attempt but before confirmation arrived
- **THEN** only one attempt is recorded with the original concept, explanation and rating
- **AND** after confirmation the learner sees updated progress and can choose to continue or finish

#### Scenario: Save refused

- **WHEN** an attempt is refused
- **THEN** Practice preserves the explanation and assessment, shows the refusal and does not advance or claim credit

#### Scenario: Reopen after restart

- **WHEN** a learner reconnects after a daemon restart following a confirmed attempt
- **THEN** Practice shows the recovered plan and progress without resubmitting the attempt
