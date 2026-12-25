# Spec Delta

## ADDED Requirements

### Requirement: Paginated saved transcript

The session workspace SHALL load the latest saved transcript page and make older committed messages reachable on demand. Loading older messages MUST preserve the visible reading position, expose loading and failure states with retry, and MUST NOT duplicate or reorder messages.

#### Scenario: Older messages load without moving the view

- **GIVEN** a restored session has older saved messages beyond the latest page
- **WHEN** the learner requests older messages while reading near the top of the transcript
- **THEN** older messages are prepended in committed order and the previously visible message stays at the same position

#### Scenario: Older messages fail safely

- **WHEN** loading an older page fails
- **THEN** the workspace shows a named failure with retry, keeps already-loaded messages and does not show a duplicate page

#### Scenario: No older messages remain

- **WHEN** the learner reaches the oldest committed message
- **THEN** the workspace stops offering older-page loading and shows the start of the conversation

## MODIFIED Requirements

### Requirement: Sidebar navigation and history

The sidebar SHALL provide a new-session action, search, session history and navigation
destinations. Each session row MUST expose its title, active state and busy state to assistive
technology, and MUST convey busy state without relying on color alone. Saved history MUST load from
the daemon, reflect committed changes while connected, reach older sessions on demand and allow
confirmed deletion of idle sessions.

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

#### Scenario: Saved history restores after reload

- **GIVEN** saved sessions exist on the daemon
- **WHEN** the app reloads and reconnects
- **THEN** the sidebar lists the saved sessions in recent-activity order and keeps search and navigation usable

#### Scenario: Live history updates

- **GIVEN** the sidebar is connected and an open session is saving a committed turn
- **WHEN** another connection commits a turn or deletes a session
- **THEN** the affected row updates its order, title, busy state or removal without reloading the app

#### Scenario: Older sessions load on demand

- **GIVEN** more saved sessions exist than the first page shows
- **WHEN** the learner requests older sessions
- **THEN** the next page is appended in order without duplicates and reaches a named end state when no older sessions remain

#### Scenario: Delete an idle session

- **GIVEN** a saved session has no active turn
- **WHEN** the learner confirms deletion from the sidebar
- **THEN** the row disappears, focus moves to a valid remaining control and opening the old session route reports that it is missing

#### Scenario: Busy session cannot be deleted

- **GIVEN** a saved session has an active turn
- **WHEN** the learner attempts deletion
- **THEN** deletion is refused with a safe busy reason and the row and transcript remain
