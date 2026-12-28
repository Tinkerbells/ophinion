# Spec Delta

## ADDED Requirements

### Requirement: Direct conversation entry

With no session selected the home workspace SHALL show learning guidance and an editable composer without requiring sidebar interaction. Merely opening home MUST NOT create history or submit a message.

#### Scenario: Draft before configuring a model

- **WHEN** a learner opens home with no usable model, types a question and visits configuration
- **THEN** sending a model question is blocked with one explanation and one configuration action, but direct study remains available on connection
- **AND** returning restores the unsent draft without a saved-history claim

#### Scenario: Preview without a turn

- **WHEN** a learner previews a recommendation or receives a local program command result
- **THEN** no saved conversation appears until a learning step or conversation turn commits

#### Scenario: Start from home

- **WHEN** the learner submits a nonblank home draft with a usable model
- **THEN** exactly one session becomes active with the chosen model and reasoning and the question is submitted once
- **AND** a failure leaves the question available for retry in that session

#### Scenario: Missing session link

- **WHEN** the learner opens a link to a session confirmed missing
- **THEN** the workspace identifies the missing session and offers recovery instead of silently opening a new draft

### Requirement: Compact session navigation

The sidebar SHALL keep search and new session actions above scrolling history and destinations reachable below it. History MUST use collapsible groups, a filled current row and no per-row separators or selection checkmarks.

#### Scenario: Search collapsed history

- **WHEN** the learner invokes search by shortcut or toolbar action
- **THEN** a labeled search field receives focus and matches are visible even in previously collapsed groups
- **AND** clearing the query restores the prior group expansion state

#### Scenario: Sessions without learning goals

- **WHEN** sessions have no known goal
- **THEN** they remain selectable in a recent sessions group without fabricated goal labels
- **AND** a busy session has a named indicator distinct from the current row highlight

### Requirement: Aligned conversation column

Below a compact title bar the transcript and bottom composer SHALL share a centered column capped at 860 logical units in the available workspace. Learner text MUST have a rounded neutral fill and explanations MUST appear directly on the canvas. Authors MUST remain identifiable to assistive technology.

#### Scenario: Read while changing pane widths

- **WHEN** the learner opens the context pane or collapses the sidebar while reading earlier messages
- **THEN** the conversation and composer recenter together without jumping to the newest message
- **AND** new content follows the bottom only when the learner is already near it

### Requirement: Integrated conversation controls

The composer SHALL group multiline entry, model, supported reasoning choices and one primary action inside one rounded boundary. The message field MUST have an accessible name without a separate visible form heading.

#### Scenario: Draft during a response

- **WHEN** a response starts
- **THEN** Stop replaces Send in the same position and no second send action is available
- **AND** stopping restores Send without losing text typed during the response

#### Scenario: Long draft on a narrow phone

- **WHEN** the learner enters multiple lines with the keyboard open
- **THEN** the field grows until further text scrolls inside it and the toolbar stays reachable without horizontal page scrolling
- **AND** model selection opens above the keyboard and returns focus to its trigger on dismissal
