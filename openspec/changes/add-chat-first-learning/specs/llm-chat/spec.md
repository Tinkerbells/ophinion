# Spec Delta

## MODIFIED Requirements

### Requirement: Chat uses configured daemon models

Chat SHALL list models from enabled providers on the connected daemon and mark disabled, unreachable, unauthenticated or missing providers unavailable with a safe reason. Without a usable model, chat MUST block model requests, explain why and offer Models, but allow direct study. Desktop SHALL use the shared host bridge; web and native clients SHALL require an explicit session-only endpoint and token and MUST NOT connect automatically.

#### Scenario: Provider catalog appears in chat

- **WHEN** the client is connected to a daemon with an enabled ready provider that exposes at least one model
- **THEN** the session model selector lists that provider's models and a default ready model can be selected without visiting Models

#### Scenario: No provider configured

- **WHEN** the daemon has no enabled provider with an available model
- **THEN** the composer explains that no model is configured and does not dispatch a model message

#### Scenario: Desktop and direct connection sources

- **WHEN** the app runs as the desktop build with a ready daemon
- **THEN** chat obtains providers and sends messages over the host bridge without endpoint or token input
- **AND** a web or native client without the bridge requires an explicit endpoint and token before chat can load providers

#### Scenario: Provider becomes unavailable

- **WHEN** the selected provider is disabled or becomes unreachable while a session holds its model selection
- **THEN** the model is shown as unavailable with a safe reason and model requests are blocked until another usable model is selected

#### Scenario: Restored selection is unusable

- **WHEN** a restored session has no available provider
- **THEN** chat generation remains blocked but direct study commands, manual answers and confirmations work with the connected daemon

### Requirement: Send a conversation turn and receive a reply

Submitting a nonblank ordinary conversation message SHALL send the session's eligible prior conversation history plus the new learner message to the daemon as one bounded chat task using the session's selected model route. At most one turn per session MAY be active. On success the learner message and assistant reply SHALL appear in order in the transcript, and the composer draft SHALL be cleared only after dispatch.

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

#### Scenario: Separate conversation from study

- **WHEN** a session contains a learning card, private answer draft and an ordinary question
- **THEN** only the ordinary question and eligible conversation history enter the ordinary chat task, never raw card records, drafts or concealed references
