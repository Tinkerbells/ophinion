# Spec Delta

## Purpose

Allows a tutor to combine readable instructional content and accessible interactions in the same conversation entry.

## ADDED Requirements

### Requirement: Compose a learning message

An authorized tutor SHALL be able to combine formatted prose, formulas, inert code, tables, diagrams, examples, hints and an answer request in reading order. One message MUST have at most one live submission target. Only validated content from a permitted interaction can create controls. The application owns the meaning and presentation of actions.

#### Scenario: Mixed question

- **WHEN** a tutor poses a probability problem with a formula, a table and four choices
- **THEN** the learner sees one ordered message, can select a labeled option and submit it without opening a different view
- **AND** neither the displayed question nor its accessibility text, copy output or saved public history exposes the unreleased key or solution

#### Scenario: Untrusted output

- **WHEN** a message quotes control syntax or a proposed widget requests an undeclared action, executable handler, invalid binding or excessive content
- **THEN** no active control or privileged operation results and safe readable material or a recovery action remains available

### Requirement: Stable streaming and replay

Completed content SHALL stay readable while a response streams. Incomplete, stopped or rejected requests MUST NOT accept input. A successful response SHALL preserve block order and identity through rendering, paging, reconnect and restart without reissuing work.

#### Scenario: Split at arbitrary boundaries

- **WHEN** a stream splits a formula, a code fence and a choice before finishing the response
- **THEN** no partial control can submit, earlier completed content keeps its place and the final message matches the restored message

#### Scenario: Repeat or restore

- **WHEN** two clients receive the same committed question and one submits
- **THEN** both display the same question, option order and submitted response once, and neither can use a stale control to submit another result

### Requirement: Accessible answers and help

The learner SHALL be able to answer through a single choice, multiple selections, a short or extended text reply, or a supported structured interaction. Selection is editable before deliberate submission. Help and disclosure MUST be limited to what the current phase allows.

#### Scenario: Choose with a keyboard

- **WHEN** a learner enters a single-choice group, uses arrow keys or Space and requests clarification
- **THEN** the current option is named and visibly selected, the selection survives clarification and no result is sent until submission

#### Scenario: Change input method

- **WHEN** the learner uses touch, keyboard or assistive navigation on a small display
- **THEN** each action has an accessible name, a non-color state cue and a reachable target; reordering never requires dragging and only the formula or code area may scroll horizontally

#### Scenario: Unavailable interaction

- **WHEN** a compatible client lacks a specialist component
- **THEN** it shows the readable question and an equivalent supported answer path or explicit manual resolution without inventing a submission
