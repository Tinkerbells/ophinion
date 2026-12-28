# Spec Delta

## Purpose

Stores, synchronizes and manages durable daemon-owned chat sessions and committed transcript history for the local learner workspace.

## ADDED Requirements

### Requirement: Durable chat session store

The daemon SHALL persist chat session metadata and committed transcript messages in its local data directory. Sessions, titles, selections, optional goals, last reported context usage and committed messages MUST survive client reload, app restart and daemon restart, and restored history MUST match the last committed state.

#### Scenario: Sessions survive daemon restart

- **GIVEN** the daemon has committed two chat sessions with different titles and transcripts
- **WHEN** the daemon restarts and a client lists and opens those sessions
- **THEN** both sessions appear with their previous metadata and transcripts in committed order

#### Scenario: Restored transcript keeps committed status

- **GIVEN** a session contains a completed turn and a stopped partial turn
- **WHEN** the client reloads the session after restart
- **THEN** the completed turn and the stopped partial appear with their roles, text and stopped status

### Requirement: Committed turn boundaries

A chat turn SHALL become durable only at a terminal boundary. Success commits the learner message and authoritative assistant reply atomically, Stop with partial text commits the learner message and stopped partial atomically, and failure or cancellation without content commits nothing. A turn MUST commit at most once for its identifier.

#### Scenario: Successful turn commits atomically

- **WHEN** a chat task succeeds with a final reply
- **THEN** the session transcript gains the learner message and that reply once, in order, before the turn is reported complete

#### Scenario: Stop with partial content commits a stopped turn

- **WHEN** the learner stops a running turn after assistant text has arrived
- **THEN** the session transcript gains the learner message and the arrived assistant text marked stopped once, and no later task content changes it

#### Scenario: Failed turn leaves history unchanged

- **WHEN** a chat task fails or is cancelled before any assistant content arrives
- **THEN** the persisted transcript and session list are unchanged

#### Scenario: Duplicate completion does not duplicate messages

- **WHEN** a terminal commit is retried or observed more than once for the same turn
- **THEN** the transcript contains only one learner message and at most one assistant message for that turn

### Requirement: New session persistence

An empty session MUST remain local until its first learning step or conversation turn commits. It SHALL then appear in saved history under the same identifier without a duplicate local row. A program command result alone MUST NOT save the session.

#### Scenario: Empty session is not saved

- **GIVEN** the learner opens a session without committing a turn or a learning step
- **WHEN** the app reloads
- **THEN** no saved session is listed for that empty session

#### Scenario: A step saves a model-free session

- **WHEN** the learner opens a first learning step without a model
- **THEN** a single session is saved with a title derived from the concept and no invented conversation turn
- **AND** a later model turn requires a model and preserves the session identity and title

#### Scenario: First committed turn creates saved history

- **GIVEN** the learner sends the first message in a new session
- **WHEN** that turn succeeds or stops with partial content
- **THEN** one saved session appears in history and the active route keeps the same session identifier

### Requirement: Daemon-owned active turn

The daemon SHALL allow at most one active chat turn per session across connections and reloads. Submission while a turn is active MUST be rejected with a safe busy reason without changing the transcript. A terminal result MUST still commit when the requesting client disconnected or reloaded.

#### Scenario: Concurrent submission is refused

- **GIVEN** a session has an active turn submitted by one client
- **WHEN** another client submits a message to the same session
- **THEN** the second submission is rejected as busy and the transcript is unchanged

#### Scenario: Completion commits after the window closes

- **GIVEN** a turn is running when the requesting client closes or reloads
- **WHEN** the task subsequently succeeds
- **THEN** the committed turn is present when the client next loads the session

### Requirement: Ordered bounded transcript history

Transcript entries SHALL keep their original sequence positions. Committed conversation turns are immutable; a learning step updates in place. Reads MUST return a bounded latest page with an explicit indication when older messages exist, and older messages MUST be retrievable on request without gaps or reordering. Oversized messages or pages MUST be bounded and marked as truncated.

#### Scenario: Latest page and older page reconstruct the transcript

- **GIVEN** a session has more committed messages than one page can return
- **WHEN** the client reads the latest page and then requests older pages until none remain
- **THEN** the assembled transcript equals the committed order with no duplicates or omissions

#### Scenario: Oversized content is bounded

- **WHEN** a committed message or page exceeds the configured bound
- **THEN** the daemon returns a bounded payload with an explicit truncation marker instead of an unbounded frame

### Requirement: Session list ordering and paging

The daemon SHALL list persisted sessions ordered by most recent activity and return bounded pages with an explicit indication when older sessions exist. Newly committed activity MUST move a session to the top of the order, and a deleted session MUST be absent.

#### Scenario: Activity reorders sessions

- **GIVEN** session A is newer than session B
- **WHEN** a new turn commits in session B
- **THEN** session B appears before session A in the next session list read

#### Scenario: Older session pages are reachable

- **GIVEN** more sessions exist than one page returns
- **WHEN** the client reads successive older pages
- **THEN** every persisted session is reachable once in descending activity order

### Requirement: Live session and transcript synchronization

Connected clients SHALL receive committed session-list and transcript changes through subscriptions. A client that reconnects or misses updates MUST recover to the authoritative committed state without missing, duplicated or stale messages.

#### Scenario: Remote commit appears while a session is open

- **WHEN** a turn commits for the open session while the client is subscribed
- **THEN** the transcript and session summary update once without reloading the app

#### Scenario: Missed update recovers without gaps

- **GIVEN** a client misses one or more committed updates while disconnected
- **WHEN** it reconnects to the same session or session list
- **THEN** it catches up to the authoritative committed state or reloads a snapshot without gaps or duplicates

### Requirement: Persisted selection and session metadata

The daemon SHALL persist each session's title, optional goal, optional model and reasoning selection and last reported context usage. A session without an explicit title MUST receive a bounded deterministic title from the first committed concept or learner message, and a fork MUST use `Branch of <source title>`.

#### Scenario: Selection and usage restore

- **GIVEN** a session was saved with a selected model, reasoning level and reported context usage
- **WHEN** the client reloads the session
- **THEN** the same selection and usage are restored, or the selection is shown unavailable with a safe reason when the model no longer exists

#### Scenario: Deterministic title assignment

- **GIVEN** a new session has no title when its first turn commits
- **WHEN** the turn completes and history is listed
- **THEN** the title is a bounded preview derived deterministically from the first learner message

#### Scenario: Fork title

- **WHEN** a learner forks a session titled `Algebra review`
- **THEN** the new session is titled `Branch of Algebra review`

### Requirement: Durable session fork

Forking at a committed entry SHALL save the source transcript through that entry, including any selection and goal. Learning steps MUST be frozen read-only copies with no active claim. The source MUST remain unchanged and the fork MUST survive restart.

#### Scenario: Fork copies the committed prefix

- **GIVEN** a source session has committed messages
- **WHEN** the learner forks at a selected committed message
- **THEN** a new session appears with the copied prefix, source selection and source goal, and the source transcript is unchanged

#### Scenario: Fork rejects unknown message

- **WHEN** a fork names a message that is absent from the source session
- **THEN** the request fails safely and no new session is created

#### Scenario: Fork survives restart

- **GIVEN** a fork was created successfully
- **WHEN** the daemon restarts
- **THEN** the fork remains listed and opens with the copied transcript

### Requirement: Durable session deletion

Deleting a session SHALL durably remove its metadata and transcript so it is absent from lists and cannot be opened after restart. Deletion MUST be refused with a safe reason while a turn in that session is active.

#### Scenario: Delete removes saved history

- **GIVEN** an idle saved session exists
- **WHEN** the learner confirms deletion
- **THEN** the session disappears from history and stays absent after reload and daemon restart

#### Scenario: Busy session refuses deletion

- **GIVEN** a saved session has an active turn
- **WHEN** deletion is requested
- **THEN** deletion is refused with a safe busy reason and the session and transcript remain intact

### Requirement: Persisted data privacy

Persisted session data and storage MUST NOT contain reasoning, transient live stream buffers, unsent drafts, local attachment payloads, provider secrets, runtime tokens or raw provider payloads. Restored turns MUST keep reasoning excluded from answers, copy and later conversation history.

#### Scenario: Reasoning is absent after reload

- **GIVEN** a turn streamed displayable reasoning and then completed
- **WHEN** the session is restored from persistence
- **THEN** the answer text is present and no reasoning content appears in the transcript, storage or later provider history

#### Scenario: Local-only drafts and attachments are not saved

- **GIVEN** a session has an unsent draft or local attachment
- **WHEN** the app reloads
- **THEN** the saved transcript contains only committed messages and no draft or attachment payload

### Requirement: Crash-safe versioned session store

The session store SHALL be versioned and crash-safe. An interrupted commit MUST roll back without inventing content, leave the previous committed transcript readable, and preserve committed turns across restarts. A store or session that cannot be read or has an unsupported future version MUST fail safely without overwriting data.

#### Scenario: Interrupted commit is discarded

- **GIVEN** the daemon stops while committing a turn to the session store
- **WHEN** it starts again
- **THEN** all earlier committed turns are readable and the incomplete turn is absent without fabricating a message

#### Scenario: Future store version is refused safely

- **GIVEN** the local store carries a schema version newer than the running daemon understands
- **WHEN** the daemon starts
- **THEN** it refuses to use that store and does not rewrite or delete it

#### Scenario: Unreadable session reports a safe error

- **GIVEN** one saved session record is malformed
- **WHEN** the client opens that session
- **THEN** the workspace shows a safe load failure instead of an empty saved transcript, while other sessions remain usable
