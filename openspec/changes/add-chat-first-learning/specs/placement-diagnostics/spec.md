# Spec Delta

## MODIFIED Requirements

### Requirement: Select and inspect placement concepts

Placement SHALL open within the session transcript, use the shared session-only learning connection and list confirmed concepts grouped by topic with their current mastery. Opening Placement or selecting a concept MUST NOT record an attempt, and the concept reference MUST remain hidden until requested.

#### Scenario: Select without recording

- **WHEN** a connected learner opens Placement and selects a concept, then leaves without assessing it
- **THEN** no attempt is recorded and the graph and plan remain unchanged

#### Scenario: Reveal reference

- **WHEN** a learner requests the concept reference during placement
- **THEN** the reference becomes visible while any explanation remains editable, a missing reference is identified and revealing records no attempt

#### Scenario: Optional explanation in chat

- **WHEN** a learner selects a diagnostic concept without a model and chooses an explicit assessment without entering text
- **THEN** confirmation is possible in the same workspace and returns the confirmed diagnostic result and choices to continue or finish
