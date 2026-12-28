# Spec Delta

## Purpose

Lets the learner study and record progress in an ordinary conversation workspace, including when no model or plugin is enabled.

## ADDED Requirements

### Requirement: Direct study from any workspace

Home, local and saved sessions SHALL offer Start or Continue, Next, Review and Check my level, equivalent to `/learn`, `/next`, `/review` and `/placement`. These actions require a connected learning service but no model, plugin or prior conversation. Neither a command nor an invented reply enters model history.

#### Scenario: Start without a provider

- **WHEN** the learner starts with no model or plugins
- **THEN** the current step resumes or the first eligible item opens with its title, reason and prompt
- **AND** no provider call, dummy selection or artificial learner message is created

#### Scenario: Choose by reason

- **WHEN** the plan has relearning, due reviews and new material
- **THEN** Next follows authoritative priority and topic order while Review takes due reviews only
- **AND** locked new items never appear and an empty review queue does not fall through to new material

#### Scenario: After program application

- **WHEN** an application is confirmed in a local workspace
- **THEN** the learner can start there or choose diagnostics without opening another destination
- **AND** the local workspace remains addressable before and after the first saved step

#### Scenario: Unknown command

- **WHEN** ordinary chat text begins with an unregistered slash token
- **THEN** it follows ordinary chat rules and does not open a step

### Requirement: Differentiate empty, unavailable and finished plans

The workspace MUST distinguish loading, disconnected, failed, empty graph, blocked material and nothing due. Only confirmed data can establish an empty plan. A learner with no model MUST be able to create a first concept from chat.

#### Scenario: First concept

- **WHEN** the graph is empty and the learner enters a title and optional reference
- **THEN** a refused save keeps the input; an accepted concept becomes selectable only after plan confirmation

#### Scenario: Nothing due

- **WHEN** no current item is eligible
- **THEN** the learner sees the next known review time or unmet prerequisites where applicable and can refresh or finish

#### Scenario: Disconnected

- **WHEN** the learning connection drops
- **THEN** the last known state is marked stale, a recovery action is offered and no offline write is claimed

### Requirement: One active step per session

A step MUST pin its concept, mode, reason and prompt. It SHALL distinguish explanation, waiting for an answer, discussion, awaiting assessment, completed and skipped states. Only completion or explicit dismissal releases an active step. A learner can finish a session without losing an unfinished step.

#### Scenario: Competing starts

- **WHEN** two clients request different steps in one session
- **THEN** at most one opens and the other sees the existing step with resume and explicit skip choices

#### Scenario: Skip a topic

- **WHEN** the learner asks to move past a topic and confirms the skip
- **THEN** the step closes without credit; the next suggestion excludes that topic for this pass only
- **AND** no alternative yields a finish or revisit choice, not a loop or a scheduler change

#### Scenario: Changed graph

- **WHEN** the pinned concept is removed, replaced or no longer eligible
- **THEN** the original prompt and local draft remain identifiable, submission is refused and the learner can dismiss and choose again

### Requirement: One composer with explicit intent

The bottom composer SHALL identify whether Send submits an answer for the named step or asks a chat question. The learner MUST be able to switch without losing either draft. Only an explicit answer submission binds text to the step. No card may require a second free-text field.

#### Scenario: Ask without answering

- **WHEN** the learner switches to Ask to request clarification, then returns to Answer
- **THEN** the question is not graded, the step remains active and the previous answer draft returns

#### Scenario: Revise after discussion

- **WHEN** the learner submits a revised answer before confirmation
- **THEN** the latest revision is visible and earlier proposed assessments cannot be confirmed

#### Scenario: Busy or stopped

- **WHEN** a reply is in flight and the learner types the next draft and presses Stop
- **THEN** the reply stops without resending the draft, discarding the active step or reversing a confirmed attempt

### Requirement: Manual recall and diagnostic assessment

Recall MUST require a nonblank bounded explanation. A diagnostic explanation is optional. References remain hidden during testing until requested, with an explicit missing state. Assistance and reveal are visible separately from outcomes. Only a deliberate confirmation of correct, partial or incorrect can record evidence.

#### Scenario: Reveal is not credit

- **WHEN** the learner reveals the reference then edits the answer
- **THEN** the assistance is marked, the answer stays editable and no attempt is recorded

#### Scenario: Missing inputs

- **WHEN** a recall answer is blank or the assessment is unset
- **THEN** the missing input is identified and no confirmation is dispatched

#### Scenario: Confirm and continue

- **WHEN** an outcome is submitted
- **THEN** pending, uncertain, refused and confirmed states are distinct; refusals preserve the answer and choice
- **AND** only confirmed progress and refreshed plan permit the next recommendation; Continue and Finish are explicit actions

### Requirement: Durable learning entries without a model turn

The first committed learning step SHALL save its session under the same identity, including a meaningful title and an optional model selection. Ordered history MUST restore the prompt, submitted answers, assistance, stage and confirmed result across paging, reloads, restarts and other clients. An empty preview does not save a session.

#### Scenario: First entry is a card

- **WHEN** a local session saves its first step twice after a lost response
- **THEN** one saved session with one ordered entry appears and a later ordinary turn can use the same session

#### Scenario: Open step beyond the latest page

- **WHEN** the learner reopens a session with an unfinished step earlier in history
- **THEN** Resume reaches the step and restores its committed state without rearranging the transcript

#### Scenario: Recover a gap

- **WHEN** a client misses a confirmation and reconnects
- **THEN** the original card shows its read-only outcome once, without an editable duplicate

#### Scenario: Unsent work

- **WHEN** a learner changes sessions or reconnects to the same daemon within the open window
- **THEN** unsent drafts stay local to their session and intent; they are absent from restored history after window reload and never follow a connection to another daemon

### Requirement: History boundaries and compatibility

A fork SHALL copy the selected history prefix as read-only learning history without a live step or future updates from the original. Deleting a conversation MUST NOT remove learning evidence. Unsupported record formats MUST be negotiated or refused safely, never silently dropped.

#### Scenario: Fork before confirmation

- **WHEN** the learner forks an unanswered question and later completes the original
- **THEN** the branch keeps a non-actionable snapshot and cannot confirm the source step

#### Scenario: Delete after completion

- **WHEN** the learner deletes an idle session with a recorded attempt
- **THEN** its chat history disappears but progress, schedule and evidence survive

#### Scenario: Version mismatch

- **WHEN** a client cannot read learning entries
- **THEN** it receives only supported data or an explicit upgrade reason before incompatible data; legacy text history still opens on an upgraded client
