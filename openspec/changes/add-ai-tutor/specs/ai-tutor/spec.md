# Spec Delta

## Purpose

Turns ordinary conversation into a guided study session with explicit learner control over programs, assistance and evidence.

## ADDED Requirements

### Requirement: Create and start a program through conversation

A learner with a configured and authorized tutor SHALL be able to describe a goal, constraints and gaps in ordinary language and review a program inline. Ambiguous goals require clarification. Generation, including retries, MUST reuse the existing proposal lifecycle and never imply that generation alone changed the graph.

#### Scenario: First message is a goal

- **WHEN** a learner describes a two-week JavaScript interview goal and difficulty with asynchronous code
- **THEN** the tutor offers the goal and constraints for generation in that conversation without requiring a saved chat or command
- **AND** the learner can see progress, cancel, inspect topics, concepts, prerequisites and proposed changes, reject, request a revision or explicitly apply

#### Scenario: Apply a particular revision

- **WHEN** the learner confirms the displayed program
- **THEN** only that reviewed revision takes effect once; changed material differences require fresh review
- **AND** on success the same workspace offers Check my level and Start learning, and refusal keeps the proposal reviewable

#### Scenario: Recover generation

- **WHEN** a learner reloads during generation or reopens its ready result
- **THEN** the same generation and current actions return, without a second paid request or automatic apply

#### Scenario: Ambiguous request

- **WHEN** the learner asks what studying JavaScript would involve without asking for a program
- **THEN** the tutor can discuss or clarify without starting generation

### Requirement: Teach according to the reason for study

The tutor SHALL distinguish first exposure, due retrieval, diagnostics and re-explanation. It MUST use eligible concepts and let the learner advance from instruction to a distinct test. Reading an explanation alone never counts as success.

#### Scenario: New material

- **WHEN** a novice starts an unfamiliar concept
- **THEN** the tutor explains it, works through a concrete example and asks a different question about the same principle

#### Scenario: Review or diagnostic

- **WHEN** a learner asks to be quizzed or to check prior knowledge
- **THEN** the tutor asks for unaided recall first without displaying the reference or worked answer

#### Scenario: Difficulty

- **WHEN** the learner confirms a partial or incorrect response
- **THEN** the tutor addresses the specific gap with a different explanation, offers a prerequisite check where relevant and invites a new attempt
- **AND** a new check uses a fresh step and does not change the original result

#### Scenario: No suitable task

- **WHEN** no eligible item exists
- **THEN** the learner sees the reason and can change focus, create material or finish without invented progress

### Requirement: Discuss without losing the question

During an open step the tutor SHALL allow simpler explanations, alternative examples, related questions, graduated hints, revised answers and explicit topic skips. It MUST distinguish a discussion from an answer. Interview practice presents one eligible question at a time and waits for a response.

#### Scenario: Correct after a hint

- **WHEN** a learner confuses two queues, asks for a hint and revises the order
- **THEN** the tutor identifies what was right, targets the misconception without immediately giving the solution and acknowledges assistance in feedback on the latest answer

#### Scenario: Side question

- **WHEN** a learner asks how the example differs in another environment
- **THEN** the conversation can branch into explanation and return to the same unanswered prompt without a new attempt

#### Scenario: Mock interview

- **WHEN** a learner requests a mock interview then asks to skip a topic
- **THEN** the tutor waits for each answer and offers the next eligible alternative after explicit skip; no skipped item earns credit

### Requirement: Review a proposed assessment

A tutor assessment SHALL identify the active step, the submitted answer it evaluates, a suggested correct, partial or incorrect outcome, specific feedback and any assistance used. The learner MUST be able to accept, change, dismiss or self-assess. No proposal or conversation alone can alter mastery.

#### Scenario: Override a suggestion

- **WHEN** the learner changes partial to incorrect and confirms
- **THEN** only incorrect is recorded, with the feedback distinguished from the confirmed assessment

#### Scenario: Late proposal

- **WHEN** the learner revises, skips or confirms before feedback returns
- **THEN** the obsolete suggestion cannot be acted on and no evidence is overwritten

#### Scenario: Grading fails

- **WHEN** evaluation is stopped, unavailable or out of budget
- **THEN** the submitted answer remains available for self-assessment without a second answer or paid retry

### Requirement: Command-free learning journey

A configured learner SHALL be able to complete a full cycle from a goal through a later due review in chat without slash commands, visiting the graph or navigating to a separate trainer.

#### Scenario: Return for the first due review

- **WHEN** a learner describes a goal, reviews and applies a proposal, checks prior knowledge, studies an unlocked new concept, answers and confirms a correct result, then returns when the review is due
- **THEN** home identifies the due work and Continue resumes retrieval with previous confirmed progress
- **AND** one confirmed review updates the same concept across clients without recreating the program
