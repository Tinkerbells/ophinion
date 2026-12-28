# Spec Delta

## Purpose

Adapts the help provided within one study step while keeping assessment and scheduling under learner and core control.

## ADDED Requirements

### Requirement: Exercise interactions in the transcript

Free-text answers SHALL use the session composer. Single choice, multiple selection and ordering SHALL use accessible interactions within the question message. Only deliberate submission sends the response. A clarification MUST NOT submit or discard an answer.

#### Scenario: Explain why

- **WHEN** a learner gives the correct conclusion without the requested reasoning
- **THEN** feedback distinguishes the conclusion from its justification and requests the missing reasoning before proposing an assessment
- **AND** a recall exercise still requires the learner's own nonblank explanation before confirmation, even when the prediction used a choice

#### Scenario: Read code only

- **WHEN** a learner receives code and is asked to predict output or execution order
- **THEN** the code is displayed as inert text, never executed or sent to a runner, and the learner can explain their prediction

#### Scenario: Single choice

- **WHEN** a learner changes the selected option and asks for clarification
- **THEN** the selection is retained and the key stays hidden until explicit reveal or feedback on a submitted choice
- **AND** only an item with distinct labeled choices and exactly one valid key can be offered

#### Scenario: Multiple selections and order

- **WHEN** the learner checks several options or rearranges steps
- **THEN** invalid combinations are identified before submission and the response is checked as a set or sequence according to the displayed instructions

### Requirement: Immediate practice feedback

Practice SHALL show the submitted answer and explain the decisive reasoning even for a correct result, after any required justification has been submitted. A key match MUST NOT substitute for a valid explanation or a confirmed rating. A stored fixed-answer comparison and available explanation require no model call.

#### Scenario: Lucky guess

- **WHEN** a learner predicts callback order correctly but attributes it to parallel execution
- **THEN** feedback distinguishes the right sequence from the wrong reason and offers a targeted explanation and a different problem without awarding mastery

#### Scenario: Disputed key

- **WHEN** the learner disputes the proposed solution
- **THEN** they can decline or change the rating and the disputed revision is withheld from future selection until reviewed

### Requirement: Deferred test feedback in chat

A learner SHALL be able to start a stated number of mixed questions, move between them, submit or revise individual responses and see answered counts separate from position. The test MUST withhold solutions, hints and individual verdicts until explicit final submission. No test score alone records evidence.

#### Scenario: Reopen a test

- **WHEN** the learner reconnects at question four with two answers submitted and asks for help
- **THEN** the same order, position and two responses return, procedural clarification remains available and neither the answer nor the interim score appears

#### Scenario: Submit with a gap

- **WHEN** the learner submits a test with an unanswered question
- **THEN** the omission is identified before final acceptance; afterwards the summary distinguishes correct, incorrect, pending evaluation and unanswered items and offers explanations for review
- **AND** only explicitly confirmed answered items can produce one attempt each, even after restart or repeated delivery

#### Scenario: Abandon a test

- **WHEN** the learner cancels instead of submitting
- **THEN** unanswered and submitted items grant no credit and the conversation can return to the plan

### Requirement: Fade assistance within a skill

For a new or struggling learner the session SHALL offer a worked solution, a related incomplete example and then a distinct independent transfer problem. A learner may decline guidance. Help level and explicit reveals MUST accompany feedback. A demonstration or intermediate step MUST NOT count as independent retrieval.

#### Scenario: From solution to transfer

- **WHEN** the learner studies an example and completes the missing reasoning on a second problem
- **THEN** a different problem tests the same principle with the solution hidden and without the previous scaffold

#### Scenario: Misconception persists

- **WHEN** a reasoning step is incorrect
- **THEN** the learner receives focused feedback, can retry that step or request more help, and the sequence does not advance merely for viewing the solution

#### Scenario: Only one example

- **WHEN** no distinct transfer item exists
- **THEN** the learner sees the limitation and can choose a fresh recall prompt or request a variant; the shown solution is not relabeled as an unseen problem

### Requirement: Resume multi-part work safely

The active step MUST preserve committed subanswers, help level, selected item revision and current reasoning position. Replacing an earlier subanswer invalidates dependent feedback. Only an explicit final assessment can record one attempt.

#### Scenario: Resume halfway

- **WHEN** the learner reconnects after completing two of three reasoning prompts
- **THEN** the same third prompt opens with the prior submitted work intact and no intermediate credit

#### Scenario: Alternative solution

- **WHEN** the learner gives a different valid explanation than the sample
- **THEN** feedback uses the criteria rather than exact text equality and the learner can correct the proposal

#### Scenario: Disabled contribution

- **WHEN** the exercise provider is disabled during practice
- **THEN** the existing question and submitted work remain readable where authorized, and the learner can finish manually or dismiss without an automatic attempt
