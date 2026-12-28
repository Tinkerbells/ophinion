# Spec Delta

## ADDED Requirements

### Requirement: Tutor-enabled conversation turns

Authorized natural-language study requests SHALL use the same domain actions as direct controls. Text streaming alone MUST NOT activate an action. Ordinary chat, stop, retry and per-session routing MUST remain usable independently of tutoring support.

#### Scenario: Ask what is next

- **WHEN** a learner asks for the next task with tools enabled
- **THEN** a validated response presents the same eligible item as Next, or shows an explicit reason and the direct action if no valid presentation results

#### Scenario: Retry a turn

- **WHEN** a committed response is delivered again after a lost acknowledgement
- **THEN** the transcript shows one assistant reply and one matching learning action in order

#### Scenario: No learning grant

- **WHEN** a learner asks to review without tool access
- **THEN** ordinary chat still works and the workspace offers direct Review without granting access or claiming to have read the plan
