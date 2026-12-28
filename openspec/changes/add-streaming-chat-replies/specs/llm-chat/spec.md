# Spec Delta

## ADDED Requirements

### Requirement: Incremental assistant replies

While a chat task is active and live content is available, the assistant turn SHALL appear in the transcript and update incrementally in arrival order. When streaming is unavailable or fails, the reply MUST appear complete from the terminal task result. Display MUST NOT invent text that has not arrived and MUST batch updates so arrivals do not stall the transcript.

#### Scenario: First content appears before completion

- **WHEN** a streaming chat task emits its first assistant content while still running
- **THEN** the assistant turn shows that content before the task finishes and the session remains busy until the task is terminal

#### Scenario: Non-streaming provider

- **WHEN** the selected provider does not support incremental streaming and its task succeeds
- **THEN** no partial assistant text appears while the task runs and the complete reply appears when the task finishes

#### Scenario: Streaming failure falls back to the result

- **WHEN** live updates stop or are missed while the daemon still completes the task successfully
- **THEN** the transcript converges to the task's terminal reply without a duplicate or missing segment

### Requirement: Expandable reasoning blocks

When the selected provider supplies displayable reasoning, the assistant turn SHALL show a collapsible reasoning block separate from the answer text, with an in-progress state while reasoning streams and a completed state afterward. The block SHALL be operable by keyboard, pointer and touch, keep its position stable when toggled, and MUST NOT show an empty block when no displayable reasoning is available.

#### Scenario: Reasoning streams before the answer

- **WHEN** a streaming task emits reasoning before assistant text
- **THEN** a labeled reasoning block appears in the assistant turn in the in-progress state and the answer text follows it as it arrives

#### Scenario: Reasoning completes

- **WHEN** the task finishes streaming reasoning and the turn continues
- **THEN** the reasoning block shows the completed state, stays expandable and collapsed, and does not replace the answer text

#### Scenario: No displayable reasoning

- **WHEN** the selected provider or model does not supply displayable reasoning
- **THEN** no reasoning block appears and no reasoning text is invented

#### Scenario: Reasoning is excluded from reply and history

- **WHEN** the learner copies the assistant reply or sends a later turn in the same session
- **THEN** the copied reply and submitted conversation history contain only the assistant answer text and no reasoning content

#### Scenario: Reasoner disclosure is accessible

- **WHEN** the learner navigates the assistant turn with a keyboard or screen reader
- **THEN** the reasoning block exposes its label, expanded or collapsed state and in-progress or completed state, and streaming updates are not announced chunk by chunk

### Requirement: Recovered and reconciled streaming state

Chat SHALL reconcile live content with the task's terminal state: missed or late updates MUST NOT duplicate or skip text, and a successful task SHALL replace accumulated live assistant text with the authoritative terminal reply. A failed turn MUST remove any unconfirmed assistant partial and show the safe failure reason, and content from a cancelled or superseded task MUST NOT modify the transcript after Stop or teardown.

#### Scenario: Duplicate and late updates are ignored

- **WHEN** the same update arrives twice or an update arrives after the task reached a terminal state
- **THEN** the transcript renders each piece once and ignores the late update

#### Scenario: Failed task after partial output

- **WHEN** a streaming task fails after showing partial assistant text
- **THEN** the unconfirmed partial is removed, the safe failure reason is shown and the draft is restored as for any failed send

#### Scenario: Superseded task stays silent

- **WHEN** a new turn supersedes an older task or the session is disposed
- **THEN** updates and terminal results from the older task are ignored and the transcript keeps only the current turn's content

## MODIFIED Requirements

### Requirement: Stop and retry chat turns

Stop SHALL cancel the active daemon task for that session without clearing the next draft. Already-shown partial assistant content SHALL remain visible marked as stopped and MUST NOT be submitted as assistant history on later turns. Retrying a failed turn SHALL resubmit the same text, attachments and model selection at most once without duplicating a learner message already in the transcript.

#### Scenario: Stop an active reply

- **WHEN** the learner stops a running reply before any assistant content is shown
- **THEN** the daemon task is cancelled, the session stops showing busy, the next draft is preserved and no conversation turn is saved

#### Scenario: Stop during study

- **WHEN** the learner stops a clarification while a learning step is open
- **THEN** the step, answer draft and any already confirmed evidence remain intact

#### Scenario: Stop after partial content

- **WHEN** the learner stops a running reply after partial assistant content was shown
- **THEN** the daemon task is cancelled, the partial turn stays visible marked as stopped, further updates are ignored and the partial is omitted from later conversation history

#### Scenario: Late result after stop

- **WHEN** a cancelled or superseded task returns a late chunk or result after Stop or session teardown
- **THEN** the late content is ignored and the transcript is unchanged

#### Scenario: Retry preserves the failed turn

- **WHEN** a send fails and the learner retries it
- **THEN** the same message and model selection are sent once, and a successful reply appears without duplicating the earlier learner message
