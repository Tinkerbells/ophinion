# Spec Delta

## ADDED Requirements

### Requirement: Persisted chat history

Chat sessions and transcripts SHALL persist in the daemon, and reloading the app SHALL restore the saved session list, committed turns and learning steps. Empty sessions, unsent drafts and local attachments MUST remain window-only and MUST NOT be presented as saved history. History that cannot be loaded MUST show a safe failure rather than an empty saved transcript.

#### Scenario: Reload restores saved history

- **GIVEN** the daemon has two saved sessions with committed turns and selected models
- **WHEN** the app reloads and connects to the daemon
- **THEN** both sessions appear in history and opening either restores its committed transcript and selection

#### Scenario: Drafts and empty sessions are not saved

- **GIVEN** the learner has an unsent draft in a saved session and an empty new session
- **WHEN** the app reloads
- **THEN** the saved transcript has no draft text and the empty session is absent from saved history

#### Scenario: Restored history feeds later turns

- **GIVEN** a saved session is restored with completed turns, reasoning and a stopped partial
- **WHEN** the learner sends a later message in that session
- **THEN** the task includes the restored learner and assistant answer text in order and excludes reasoning and the stopped partial

#### Scenario: Saved history is unavailable

- **GIVEN** the daemon cannot read saved sessions or the connection is unavailable
- **WHEN** the workspace loads history
- **THEN** it shows a named failure with a retry or recovery action and does not claim the history is empty

### Requirement: Restored session selection

A restored session SHALL use its saved model and reasoning selection for later turns when that model is available. When the saved model is unavailable, the session MUST remain readable, identify the selection as unavailable with a safe reason, and block model requests until another usable model is selected. Manual study MUST remain available with a missing or absent model.

#### Scenario: No saved model

- **WHEN** a learner restores a session saved by a learning step without a model
- **THEN** the learner can resume and assess that step without configuring a provider

#### Scenario: Restored selection is used

- **GIVEN** a saved session selected model X with a reasoning level
- **WHEN** the app restores the session and the learner sends another turn
- **THEN** the model selector shows that selection and the task uses it

#### Scenario: Saved model disappeared

- **GIVEN** a saved session selected a model whose provider was removed or disabled
- **WHEN** the session is restored
- **THEN** the transcript remains readable and the composer identifies the model as unavailable and blocks only model requests

### Requirement: Saved session fork and deletion

The chat workspace SHALL let the learner fork at a committed message and delete an idle saved session with confirmation. A fork MUST remain an independent saved session; deletion MUST remove the session from history and MUST be refused while its turn is active.

#### Scenario: Fork from a restored session

- **GIVEN** a restored saved session has several committed turns
- **WHEN** the learner forks at an earlier assistant message
- **THEN** a new independent saved session opens with the transcript through that message and the source stays unchanged

#### Scenario: Delete saved session

- **GIVEN** a saved session is idle
- **WHEN** the learner confirms deletion
- **THEN** the session disappears from history and reopening its old route reports that it is missing

## MODIFIED Requirements

### Requirement: Models destination edits providers and default route

The Models destination SHALL allow adding, editing, enabling, disabling and removing built-in provider configurations, including `omp`, and selecting the default provider and model. Secret fields MUST be write-only and only their presence may be shown. Invalid saves MUST be rejected with field-specific feedback while preserving the previous valid configuration. The destination MUST NOT install or update harness executables or start interactive sign-in flows.

#### Scenario: Manage an `omp` provider

- **WHEN** the learner saves a valid `omp` provider configuration and refreshes it
- **THEN** the provider appears with its status and configured model in the catalog and becomes selectable in chat

#### Scenario: Invalid provider save

- **WHEN** the learner saves a provider configuration with a missing required field or malformed command or endpoint
- **THEN** the save is rejected with field feedback and the previously saved valid configuration remains in effect

#### Scenario: Default route changes

- **WHEN** the learner selects a new default provider and model
- **THEN** new chat tasks use that route while already running tasks keep the route captured at submission

#### Scenario: Removing a provider keeps saved chats

- **WHEN** the learner removes a provider in Models
- **THEN** its configuration and secrets are deleted while saved chat sessions remain in history
- **AND** sessions selecting its model stay readable and show that model as unavailable

## REMOVED Requirements

### Requirement: Chat transcripts stay session-only

**Reason**: Replaced by daemon-persisted chat sessions in the `chat-sessions` capability.

**Migration**: No stored chat data existed before this change. Existing window-only sessions remain visible for the current window; committed turns are saved from then on, while drafts and local attachments remain window-only.
