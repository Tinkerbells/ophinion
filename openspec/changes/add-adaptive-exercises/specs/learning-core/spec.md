# Spec Delta

## ADDED Requirements

### Requirement: Exercise evidence keeps its learning mode

Confirmed exercise evidence SHALL identify the question revision, response format and help used without changing how the underlying learning mode determines progress. Single choice is a response format, not a new mastery ladder. Previous records without exercise details MUST remain replayable.

#### Scenario: Choice during review

- **WHEN** a learner confirms a choice-based recall review after receiving a hint
- **THEN** one recall attempt with the confirmed outcome and assistance is recorded; no separate choice or hint attempt exists

#### Scenario: Test review resumes after a crash

- **WHEN** the learner confirms the first item of a submitted test twice after a lost response and leaves another unanswered
- **THEN** the same first receipt is returned, the unanswered item has no attempt and the next pending review is unchanged

#### Scenario: Rebuild evidence

- **WHEN** the learner restores old and new attempts without the exercise plugin or question bank
- **THEN** the same mastery and schedule are recovered without needing the original generator or plugin
