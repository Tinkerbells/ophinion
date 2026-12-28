# Spec Delta

## ADDED Requirements

### Requirement: One contextual reply surface

A learner SHALL be able to study from the transcript and a single free-text composer without a persistent mode selector, tutor command bar or second study panel. The destination of submission MUST be evident. A visible contextual action SHALL permit a question without submitting work or losing either draft. Direct study shortcuts MUST remain discoverable.

#### Scenario: Ambiguous prose

- **WHEN** the learner sends a general chat message while a question is open
- **THEN** the message remains discussion unless submitted as the answer to that question; any uncertain intent can be clarified without recording an answer

#### Scenario: Small viewport

- **WHEN** feedback is edited at 320 by 450 or 420 by 430 logical pixels or the keyboard reduces the available height
- **THEN** the transcript retains a readable scrollable area and the current prompt, available choices and confirmation can each be reached without horizontal page scrolling or hiding the composer manually

#### Scenario: Keyboard correction

- **WHEN** the learner opens rating correction with the keyboard
- **THEN** focus moves to the selected rating, remains visible through navigation and returns to the opener on cancellation
