# Spec Delta

## ADDED Requirements

### Requirement: Scoped daily plan over shared evidence

The core SHALL select eligible items within the requested focus before limiting results. Global prerequisite checks, priority and topic interleaving still apply. Counts and remaining totals MUST refer to the same focus and due time. Changing focus never rewrites evidence.

#### Scenario: Beyond the global page

- **WHEN** all matching reviews lie beyond the global plan limit
- **THEN** the scoped review still returns them in bounded pages with correct remaining counts

#### Scenario: Shared concept

- **WHEN** two programs include the same concept identity and the learner confirms one attempt
- **THEN** both show the same mastery, due date and history; the global plan lists the concept at most once

#### Scenario: External prerequisite

- **WHEN** the only focused new concept depends on an unmastered concept outside the focus
- **THEN** the plan reports the blocker and offers an explicit change of focus instead of scheduling an unrelated or locked item

#### Scenario: Daily work is not mastery

- **WHEN** a learner confirms two attempts on one concept shared by two programs and replays one confirmation
- **THEN** the global daily count includes two attempts, mastery counts that concept at most once and no completion forecast is inferred from those attempts alone

#### Scenario: Time passes

- **WHEN** a focused review becomes due with no intervening graph edit
- **THEN** a refreshed plan includes it at the due boundary and does not record an attempt by observation
