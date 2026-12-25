# workspace-shell Specification

## Purpose

Provides the familiar AI workspace frame — collapsible sidebar, central session workspace with
composer and model selection, and an optional context pane — across wide and compact viewports.

## Requirements

### Requirement: Responsive shell frame

The application SHALL render a leading sidebar, a central workspace and an optional trailing
context pane. At 600 logical units or more the sidebar MUST dock when open and the context pane MAY
dock. Below 600 units the shell MUST show one active pane and present the sidebar and context
pane as overlays.

#### Scenario: Open the sidebar on each viewport

- **GIVEN** the shell is open at a width of 900 units
- **WHEN** the user opens the sidebar
- **THEN** the sidebar docks beside the workspace and the workspace keeps its available width
- **AND** at a width of 420 units the sidebar appears as an overlay without changing the active session

#### Scenario: Resize while composing

- **GIVEN** the user has a draft in the composer and has scrolled the transcript
- **WHEN** the viewport crosses from 900 to 420 units and back
- **THEN** the draft, scroll position and focused field survive
- **AND** the sidebar and context pane switch between docked and overlay presentation

#### Scenario: Respect safe areas and the keyboard

- **GIVEN** a device with top or bottom system insets and an open on-screen keyboard
- **WHEN** a session opens with the composer focused
- **THEN** the top bar, transcript and composer actions remain reachable without being copied under
  system obstructions

### Requirement: Sidebar navigation and history

The sidebar SHALL provide a new-session action, search, session history and navigation
destinations. Each session row MUST expose its title, active state and busy state to assistive
technology, and MUST convey busy state without relying on color alone.

#### Scenario: Start and find a session

- **WHEN** the user activates new session and later searches by part of the session title
- **THEN** the new session becomes active and the matching row is the only session shown
- **AND** clearing the search restores the recent session list

#### Scenario: Empty and unavailable history

- **GIVEN** there are no sessions or the history cannot be loaded
- **WHEN** the sidebar is shown
- **THEN** it presents an explicit empty or error state with a next action
- **AND** navigation destinations remain usable

#### Scenario: Navigate from a compact overlay

- **GIVEN** the sidebar is open as an overlay in compact mode
- **WHEN** the user selects a session or destination
- **THEN** the overlay closes and the selected content becomes active

### Requirement: Session workspace and composer

The session workspace SHALL present a top bar, a scrollable transcript and a bottom composer with
send and stop actions. The composer MUST preserve a separate draft for each session, prevent
duplicate submission while busy, and keep its actions reachable when the keyboard is visible.

#### Scenario: Preserve drafts across sessions

- **WHEN** the user types in session A, switches to session B and returns to session A
- **THEN** each session shows its own draft and session A retains the unsent text

#### Scenario: Send once and stop

- **WHEN** the user submits a message while a response is active
- **THEN** no second submission is dispatched
- **AND** the stop action cancels the active response without clearing the next draft

#### Scenario: Empty session

- **WHEN** a session has no messages
- **THEN** the workspace shows named guidance for starting a learning session and focuses the
  composer without sending empty content

### Requirement: Per-session model and reasoning selection

The session workspace SHALL display the active model and reasoning level and allow choosing among
configured options. A selection MUST apply only to the active session, MUST NOT change defaults or
other sessions, and MUST block sending with an explicit reason when no usable model is configured.

#### Scenario: Change a model in one session

- **GIVEN** sessions A and B use the same model
- **WHEN** the user chooses another model and reasoning level in session A
- **THEN** session A shows and uses the new selection and session B keeps its previous selection

#### Scenario: No configured model

- **GIVEN** no model is available for the session
- **WHEN** the user opens the model selector or tries to send
- **THEN** the interface explains what is missing and offers a route to configuration without
  dispatching a message

#### Scenario: Unavailable model

- **GIVEN** the selected model is disabled or its provider is unreachable
- **WHEN** the user inspects the selector
- **THEN** the model is identified as unavailable with a safe reason and another configured model
  can be selected

### Requirement: Context pane

A screen MAY request a trailing context pane. When requested on a wide viewport the shell SHALL
show it beside the workspace; on a compact viewport it MUST present the same content as an
overlay. Closing it MUST return focus to its opener or to the workspace heading.

#### Scenario: Open and close the context pane

- **WHEN** the active screen opens its context pane and the user closes it
- **THEN** the pane appears only on the side of the active screen and focus returns to the opener
- **AND** when the viewport is compact the pane overlays the workspace without losing the draft

### Requirement: Shell slot contract

Navigation entries, workspace screens and context pane content SHALL be contributed through one
public shell contract used by built-in screens and future plugin panels. A contribution MUST
declare its destination label and selected state, and removing it MUST restore the previous active
destination if it was selected.

#### Scenario: Built-in and future panel destinations

- **WHEN** the application registers a navigation entry and its screen through the shell contract
- **THEN** the entry appears in the sidebar and activating it renders the screen in the central
  workspace
- **AND** removing a selected entry returns the shell to the previous valid destination

### Requirement: Keyboard and accessible shell chrome

Shell regions and controls SHALL expose accessible names, roles and states. Keyboard users MUST be
able to toggle the sidebar, focus search, start a session and open model selection, with visible
focus and focus restoration after overlays close.

#### Scenario: Operate the shell by keyboard

- **WHEN** a keyboard user opens the sidebar, searches and selects a session
- **THEN** focus moves logically through the controls, the selected row is announced and focus is
  placed in the selected workspace
- **AND** shortcuts do not interrupt text entry in a focused composer

#### Scenario: Dismiss an overlay

- **GIVEN** the sidebar or context pane is open as an overlay
- **WHEN** the user presses Escape or system Back
- **THEN** only the overlay closes and focus returns to the control that opened it

### Requirement: Feedback and safe errors

Shell loading, empty, busy, unavailable and failure states SHALL be identified by text and at
least one non-color marker. Failure messages MUST use safe public reasons and MUST NOT expose
exception text, paths or provider secrets.

#### Scenario: History or send fails

- **WHEN** loading session history or submitting a message fails
- **THEN** the affected area shows a named failure state, a safe reason and a retry or recovery
  action while unrelated navigation and drafts remain usable

### Requirement: Retry draft ownership

Retry SHALL send text and attachments from one submission. Removing a restored attachment MUST exclude it from retry. Retrying an independently retained failure MUST NOT consume the next draft.

#### Scenario: Edited failure

- **WHEN** the user removes a file and edits text after a failed send was restored
- **THEN** retry sends the edited text without the removed file

#### Scenario: Separate next draft

- **WHEN** the user starts a new draft while a send is pending and that send fails
- **THEN** retry sends only the original submission and preserves the new draft even if some values match

#### Scenario: Attachment only edit

- **WHEN** only attachments change while the original send is pending
- **THEN** the new attachments stay separate from the failed submission and remain after retry
