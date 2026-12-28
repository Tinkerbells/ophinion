# Spec Delta

## Purpose

Lets each conversation focus on a goal while keeping one shared knowledge graph, evidence history and review schedule.

## ADDED Requirements

### Requirement: Explicit focus per session

The learner SHALL be able to name a goal and select all learning, an applied program, a bounded concept set, one topic or one concept in chat. The active focus MUST be visible and restored per session. A goal description alone never silently changes membership.

#### Scenario: Concurrent goals

- **WHEN** a learner studies JavaScript in one session and English in another
- **THEN** the tutor and direct next-task and review actions use their respective focus after switching, reconnecting or restarting; changing one does not alter the other

#### Scenario: Focus during a question

- **WHEN** a requested focus would exclude the active concept
- **THEN** the learner must finish or explicitly skip before switching, or cancel the change without losing work

#### Scenario: Ambiguous name

- **WHEN** two programs or concepts have similar titles
- **THEN** the learner chooses from distinguishable matches and no progress is merged by name

### Requirement: Program membership is inspectable

Program focus SHALL identify a specific applied revision and the concepts it declared, not every concept in the global graph. The learner MUST be able to inspect membership changes and explicitly adopt a newer revision. Removed material cannot silently map to another concept.

#### Scenario: Apply a new revision

- **WHEN** an update omits one old concept and adds a new one
- **THEN** the new membership reflects the new declaration, the omitted concept remains in the shared graph and an existing focused session keeps its selected revision until switched

#### Scenario: Missing membership

- **WHEN** an older graph has no reliable program association or a focused concept has disappeared
- **THEN** the workspace identifies missing items, offers a new selection and does not infer a replacement by title or silently switch to global study

### Requirement: Explain recommendations in the conversation

The tutor SHALL explain the current next task, at most two eligible alternatives and any blocking prerequisite in chat. The learner MUST be able to inspect progress, choose work, confirm a focus change and return to the pending question without opening another surface. Recommendations cannot change the active focus or graph by themselves.

#### Scenario: Why this question

- **WHEN** a learner asks why a review was chosen over a new topic
- **THEN** the tutor shows the confirmed due reason and any relevant prerequisites, distinguishes advice from evidence and leaves the active question and draft intact

#### Scenario: Stale suggestion

- **WHEN** another client changes the plan before the learner accepts a suggestion that is no longer eligible
- **THEN** the learner sees refreshed choices and the obsolete suggestion cannot open a different item silently

#### Scenario: Study without a pane

- **WHEN** a learner asks for progress and chooses the next task with the context pane closed
- **THEN** the same conversation shows the focus, confirmed attempts today, distinct mastered concepts, remaining gaps and next review where known, then opens the chosen question without navigation

### Requirement: Plan and progress beside the conversation

The session SHALL expose the active goal, due and new counts, weak areas, mastery, upcoming work and graph prerequisites in an optional pane. Summaries MUST distinguish current focus from global progress, confirmed facts from advice, and missing evidence from failure.

#### Scenario: Inspect a gap

- **WHEN** a learner opens a locked concept from a progress summary
- **THEN** the pane explains the unmet prerequisites, highlights related edges and offers to inspect or explicitly study a prerequisite without marking it learned

#### Scenario: Compact and wide

- **WHEN** a learner opens, resizes and closes the pane with a draft
- **THEN** the same information is docked on wide layouts and overlaid on compact ones; closing restores focus, draft and reading position

#### Scenario: Fresh progress

- **WHEN** the learner asks the tutor about progress while another client confirms an attempt
- **THEN** the next read and subscribed pane reflect the same confirmed progress and focus without exposing hidden answers
