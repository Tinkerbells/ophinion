# Spec Delta

## ADDED Requirements

### Requirement: Markdown in chat transcript

Learner messages, assistant answers and reasoning blocks SHALL render through the shared Markdown behavior while keeping reasoning separate from the answer. Streamed replies MUST render stable Markdown and converge to the completed reply; stopped partials SHALL stay formatted, and copy MUST exclude reasoning and use original source for history.

#### Scenario: Formatted assistant reply

- **GIVEN** a model returns a reply with bold text, inline code, a numbered list and nested bullet items
- **WHEN** the reply appears in the chat transcript
- **THEN** the transcript shows formatted emphasis, inline code and list structure
- **AND** literal `**`, backticks and list hyphens do not appear as answer text

#### Scenario: Streamed reply renders as it grows

- **WHEN** a streaming assistant reply emits a heading followed by a list and a code block over several updates
- **THEN** each completed block appears formatted and stays stable while the tail grows
- **AND** when the task completes the rendered answer matches the finished Markdown exactly

#### Scenario: Stopped partial stays formatted

- **WHEN** the learner stops a streaming reply after partial formatted content arrived
- **THEN** the partial reply remains visible as formatted Markdown with the stopped state
- **AND** later chunks and the terminal result do not alter it

#### Scenario: Message copy keeps the source

- **GIVEN** a completed assistant answer containing bold text, a list and inline code
- **WHEN** the learner uses the message copy action
- **THEN** the clipboard receives the message's original Markdown source without reasoning
- **AND** selection copy over the rendered answer follows the shared readable clipboard semantics

#### Scenario: Reasoning stays outside the answer

- **GIVEN** an assistant turn with displayable reasoning and an answer, both containing Markdown
- **WHEN** the turn renders and the learner copies the answer
- **THEN** the reasoning block renders in its own disclosure region and the answer renders in the message body
- **AND** copied content contains only the answer, never reasoning

#### Scenario: Conversation history keeps Markdown source

- **WHEN** the learner sends a follow-up turn after a formatted assistant reply
- **THEN** the history submitted to the provider contains the assistant reply's original Markdown text
- **AND** no rendered clipboard text, hidden math markup or display formatting is sent as history
