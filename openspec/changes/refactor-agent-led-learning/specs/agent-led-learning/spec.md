# Spec Delta

## Purpose

Lets the learner pursue a goal by answering and asking questions instead of selecting teaching operations.

## ADDED Requirements

### Requirement: Tutor chooses the next teaching move

With authorized tutoring, the conversation SHALL support clarification, plan proposals, diagnosis, worked examples, questions, hints, feedback and remediation without requiring commands or a choice of tutor mode. The tutor MUST use eligible work and distinguish advice from recorded facts.

#### Scenario: An interview goal

- **WHEN** a learner describes an interview deadline and a gap in asynchronous JavaScript
- **THEN** the tutor clarifies missing constraints or offers a program in the same conversation, without requiring the learner to open a graph or configure a lesson
- **AND** generating costs a separate decision and only explicit acceptance of the reviewed changes can alter the graph

#### Scenario: A useful choice

- **WHEN** a due review and an unlocked new topic are available
- **THEN** the tutor recommends the plan leader with a reason and offers at most two eligible alternatives, preserving the learner's choice
- **AND** an empty or blocked plan explains what can be done without inventing a task

#### Scenario: A gap appears

- **WHEN** a learner predicts a result correctly but gives a wrong explanation
- **THEN** the tutor identifies the faulty inference and offers a targeted example, a variant or a prerequisite check instead of assuming mastery
- **AND** a missing prerequisite can be proposed for review but never silently inserted

### Requirement: Conversation follows the answer

The tutor SHALL wait for a deliberate submission, then provide relevant feedback or request missing reasoning without requiring a second instruction to assess. An answer requiring paid review MUST disclose that before submission and offer manual resolution. Only explicit confirmation of a named rating records evidence.

#### Scenario: New work versus retrieval

- **WHEN** the learner accepts a suggested task
- **THEN** a new concept starts with an explanation and a different problem, whereas review and diagnosis start without the reference or worked answer
- **AND** the presented question is answerable directly without a separate start command

#### Scenario: A clarification interrupts a draft

- **WHEN** the learner asks for a hint or clarification before submitting
- **THEN** the same pending question and local draft remain available, actual assistance is identified and no answer or rating is inferred

#### Scenario: Change the suggested outcome

- **WHEN** the learner edits a proposed rating
- **THEN** the only confirmation offered applies to the selected rating; cancellation returns to the original proposal and revisions invalidate stale proposals
- **AND** accepting the current rating once makes the refreshed plan available for continuation or finishing

### Requirement: Manual continuation remains independent

The conversation MUST support direct learning without a model, tutor grant or plugin. Missing permissions MUST NOT silently reroute a tutor request as ordinary chat.

#### Scenario: Tutor becomes unavailable

- **WHEN** a model stops responding or access is revoked after submission
- **THEN** the submitted work remains visible with a safe reason and manual actions to review and self-assess or skip, without sending it again

#### Scenario: First use without a model

- **WHEN** no model or plugin is enabled
- **THEN** chat explains what works locally and offers first concept creation, direct study, diagnosis and due review without a provider call
