# llm-chat Specification

## Purpose

Lets a connected learner use configured LLM providers and harnesses (including `omp`) in the chat workspace and manage those providers from the Models destination.

## Requirements

### Requirement: Chat uses configured daemon models

Chat SHALL populate its model selector from the model catalogs of enabled providers on the connected daemon, marking disabled, unreachable, unauthenticated or missing providers as unavailable with a safe reason. When no model is available, sending MUST be blocked with an explicit explanation and a route to Models. Desktop builds SHALL use the shared host bridge connection; web and native builds SHALL use an explicit session-only endpoint and token connection and MUST NOT connect automatically.

#### Scenario: Provider catalog appears in chat

- **WHEN** the client is connected to a daemon with an enabled ready provider that exposes at least one model
- **THEN** the session model selector lists that provider's models and a default ready model can be selected without visiting Models

#### Scenario: No provider configured

- **WHEN** the daemon has no enabled provider with an available model
- **THEN** the composer explains that no model is configured and does not dispatch a message

#### Scenario: Desktop and direct connection sources

- **WHEN** the app runs as the desktop build with a ready daemon
- **THEN** chat obtains providers and sends messages over the host bridge without endpoint or token input
- **AND** a web or native client without the bridge requires an explicit endpoint and token before chat can load providers

#### Scenario: Provider becomes unavailable

- **WHEN** the selected provider is disabled or becomes unreachable while a session holds its model selection
- **THEN** the model is shown as unavailable with a safe reason and sending is blocked until another usable model is selected

### Requirement: Send a conversation turn and receive a reply

Submitting a nonblank message SHALL send the session's prior conversation history plus the new learner message to the daemon as one bounded chat task using the session's selected model route. At most one turn per session MAY be active. On success the learner message and assistant reply SHALL appear in order in the transcript, and the composer draft SHALL be cleared only after dispatch.

#### Scenario: First question and reply

- **WHEN** a learner with a usable model submits a question in an empty session
- **THEN** one chat task is submitted with the configured route and deadline, the assistant reply is appended after the learner message, and the draft is cleared

#### Scenario: Multi-turn context

- **WHEN** the learner sends a second message in the same session
- **THEN** the submitted task includes the prior learner and assistant messages in order before the new learner message

#### Scenario: Per-session model selection

- **WHEN** session A selects model X and session B selects model Y on the same connection
- **THEN** tasks submitted from session A use model X's provider and model and tasks from session B use model Y's

#### Scenario: Duplicate submit while busy

- **WHEN** the learner submits again while a reply for that session is active
- **THEN** no second task is submitted and the active turn remains the only one

### Requirement: Stop and retry chat turns

Stop SHALL cancel the active daemon task for that session without clearing the next draft and MUST NOT add a partial or fabricated assistant reply. Retrying a failed turn SHALL resubmit the same text, attachments and model selection at most once and MUST NOT duplicate a learner message already recorded in the transcript.

#### Scenario: Stop an active reply

- **WHEN** the learner stops a running reply
- **THEN** the daemon task is cancelled, the session stops showing busy, the next draft is preserved and no assistant reply is appended

#### Scenario: Late result after stop

- **WHEN** a cancelled or superseded task returns a result after Stop or session teardown
- **THEN** the result is ignored and the transcript is unchanged

#### Scenario: Retry preserves the failed turn

- **WHEN** a send fails and the learner retries it
- **THEN** the same message and model selection are sent once, and a successful reply appears without duplicating the earlier learner message

### Requirement: Safe chat failures

Chat failures SHALL surface a bounded safe public reason and MUST NOT expose runtime tokens, provider secrets, stack traces, host paths or raw provider bodies. Missing caller access, missing provider, route errors, deadlines, budget exhaustion and cancellation SHALL be distinguishable to the learner, and a failed send SHALL restore the draft when the user has not replaced it.

#### Scenario: Daemon refuses task access

- **WHEN** the daemon refuses a chat task because the caller lacks generation access or no provider is configured
- **THEN** the session shows a safe reason with the relevant next step and the draft remains available to retry or edit

#### Scenario: Provider failure does not leak internals

- **WHEN** a provider fails with an authentication, timeout or protocol error
- **THEN** the session shows a safe bounded reason and the error contains no secret, path or raw provider payload

### Requirement: Models destination lists providers and catalogs

The Models destination SHALL show the daemon connection state and every configured provider with its type, enabled state, status, bounded diagnostic and model catalog, distinguishing loading, failed and empty states. It SHALL allow testing and refreshing a provider.

#### Scenario: Provider list and refresh

- **WHEN** the learner opens Models with a connected daemon and refreshes a provider
- **THEN** the refreshed status, diagnostic and model catalog are shown without restarting the app

#### Scenario: Failed provider test

- **WHEN** the configured harness executable is missing or unauthenticated
- **THEN** the provider shows `not_installed` or `unauthenticated` with a safe diagnostic and no installation or login flow is started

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

### Requirement: Chat transcripts stay session-only

Chat sessions and transcripts SHALL remain in app memory for the lifetime of the window unless a later capability persists them. Switching between sessions SHALL preserve each session's transcript and draft, and reloading the app MUST NOT imply that unsaved chat history was stored.

#### Scenario: Switch between sessions

- **WHEN** the learner switches from a session with a completed reply to a new session
- **THEN** the first transcript and any per-session draft are preserved when returning to it

#### Scenario: Reload clears chat history

- **WHEN** the learner reloads the app after a chat
- **THEN** no previously completed chat transcript is presented as saved history
