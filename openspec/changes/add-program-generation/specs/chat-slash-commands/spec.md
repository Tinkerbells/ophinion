# Spec Delta

## Purpose

Make core actions discoverable and executable from the chat composer through Paseo-style slash
commands, starting with `/program` for program generation, without breaking ordinary slash-prefixed
messages.

## ADDED Requirements

### Requirement: Composer discovers slash commands from the command token

When the chat draft starts with `/` and the cursor is within the command token, the composer SHALL
show a command palette listing matching core slash commands with their name and description,
filtered by the typed prefix. Selecting a command SHALL replace the command token with the command
plus a trailing space and keep focus in the input. Escape SHALL dismiss the palette without changing
the draft. Once arguments follow the command token, or when no command matches, the palette MUST be
hidden.

#### Scenario: Slash opens the command list

- **WHEN** the learner types `/` at the start of an empty chat draft
- **THEN** the composer shows the available core slash commands including `/program` with its description

#### Scenario: Prefix filters commands

- **WHEN** the learner continues typing `/pr`
- **THEN** only commands whose names start with `pr` remain in the palette

#### Scenario: Selecting a command inserts it

- **WHEN** the learner selects `/program` from the palette
- **THEN** the draft becomes `/program `, focus stays in the composer and the palette closes

#### Scenario: Ordinary slash text is unaffected

- **WHEN** the draft contains `/foo` or text with a slash outside the leading command token
- **THEN** no command palette is shown and the text remains ordinary chat input

### Requirement: Slash command selection is accessible by keyboard and touch

The palette MUST support touch/tap selection and keyboard navigation with ArrowUp, ArrowDown, Tab
or Enter to choose a highlighted command and Escape to dismiss. The input and command options MUST
have accessible names and roles, and the palette MUST use the shared UI primitives and theme
tokens rather than raw platform controls.

#### Scenario: Keyboard selects a highlighted command

- **WHEN** the palette is open and the learner presses Down then Enter
- **THEN** the highlighted command is inserted and the palette closes without submitting the message

#### Scenario: Touch selection inserts the command

- **WHEN** the learner taps a command option
- **THEN** the command token is inserted and focus remains usable in the composer

### Requirement: `/program` generates from chat or starts from a goal at home

In an active saved chat session, submitting `/program` with optional instructions SHALL start a
durable generation sourced from that chat's goal, bounded recent conversation, instructions and
selected model route. On the home composer with no active saved session, `/program <goal>` SHALL
create a new local session workspace and start a goal-sourced generation from the text after
`/program`; an empty `/program` MUST report a local goal-required reason without creating a session
or calling the daemon. Commands MUST NOT persist a chat turn or submit an ordinary chat task, Stop
MUST cancel an active generation, and while running the session MUST be busy with transcript
progress. Missing model or daemon/history context MUST fail with a clear safe reason.

#### Scenario: Generate from an active chat

- **WHEN** the learner sends `/program focus on interview fundamentals` in an active saved chat
- **THEN** a generation request is submitted with that chat as source and the instruction, the transcript shows progress, and no chat task or chat message is written by the command itself

#### Scenario: Start a program from home

- **WHEN** the learner sends `/program javascript middle interview questions` on the home composer
- **THEN** a local session workspace is opened, a goal-sourced generation is submitted with `javascript middle interview questions` as the goal, and no chat task or chat turn is written
- **AND** the local session stays navigable while the ephemeral command reply is shown instead of being treated as a missing saved session

#### Scenario: Empty home command asks for a goal

- **WHEN** the learner sends `/program` on the home composer without a goal
- **THEN** a local reason explains that a goal is required, no session is created, and the daemon is not called

#### Scenario: Stop cancels an active generation

- **WHEN** the learner presses Stop while `/program` generation is running
- **THEN** the generation cancel request is sent and the command settles as cancelled without applying a proposal

### Requirement: `/program` exposes status, apply, reject and cancel subcommands

The `/program` command SHALL support reserved subcommands `status`, `show`, `list`, `apply`,
`reject` and `cancel`, with an optional generation identifier, in any workspace including home or
a local session. `show`/`status` with no identifier shall use the most recent generation for the
caller; `apply`, `reject` and `cancel` without an identifier SHALL use the most recent actionable
generation when unambiguous. Unknown subcommands MUST return command usage without submitting a
generation, chat task or graph transaction.

#### Scenario: Show latest proposal

- **WHEN** the learner sends `/program show`
- **THEN** the transcript displays the latest generation identifier, status, source, concept summary and diff summary

#### Scenario: Apply a ready proposal

- **WHEN** the learner sends `/program apply <id>` for a ready generation
- **THEN** the daemon applies it through the learning program transaction and the transcript reports the applied result with created, updated and unchanged counts

#### Scenario: Reject or cancel by id

- **WHEN** the learner sends `/program reject <id>` for a ready generation or `/program cancel <id>` for an active one
- **THEN** the corresponding state transition is requested and its result is reported in the transcript

#### Scenario: Invalid subcommand does not mutate anything

- **WHEN** the learner sends `/program delete <id>` or applies an unknown identifier
- **THEN** the command reports usage or not-found without changing the graph or any generation state

### Requirement: Command output is visible, safe and durable

Command output SHALL appear as a system/assistant result in the active transcript, bounded and free
of secrets, raw provider bodies, stack traces and host paths. The command invocation itself SHALL
NOT be written into daemon chat history. Generation results MUST remain retrievable through
`/program show` or `/program list` after reload and from another client, and applied proposals
MUST become visible through normal graph and plan sync.

#### Scenario: Reload retrieves durable result

- **WHEN** a generation completes and the client reloads the session
- **THEN** `/program show` still reports the durable generation, its status, document summary and diff

#### Scenario: Safe failure output

- **WHEN** generation fails because of provider, grant, budget or daemon failure
- **THEN** the transcript shows a stable safe message without the raw provider response, secret or stack trace

#### Scenario: Applying updates learning projections

- **WHEN** `/program apply <id>` succeeds
- **THEN** graph and plan slices receive the program update through the existing learning sync path without a reload

### Requirement: Recognized commands do not collide with normal chat

Only registered core slash commands SHALL be intercepted. A message beginning with an unrecognized
slash command SHALL be sent as ordinary chat input; a `program` command with malformed arguments
SHALL report a local usage error and leave the draft or failure retry state usable.

#### Scenario: Unknown slash command is sent normally

- **WHEN** the learner sends `/unknown topic` and no such command is registered
- **THEN** the text is submitted as a normal chat turn

#### Scenario: Malformed `/program` arguments fail locally

- **WHEN** the learner sends `/program apply` with a generation identifier that is not found or has wrong syntax
- **THEN** a bounded usage/not-found result is shown and no chat task or graph change is created
