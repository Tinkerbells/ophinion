# Spec Delta

## Purpose

Lets learners explore a custom illustration inside a lesson without trusting generated code or depending on it for assessment.

## ADDED Requirements

### Requirement: Optional inline illustration

An authorized tutor SHALL be able to offer an interactive illustration with a named learning purpose and an equivalent readable explanation. Only an explicit learner action can launch that exact revision. An illustration MUST NOT be required to solve or submit an exercise.

#### Scenario: Event loop demonstration

- **WHEN** a learner asks why a promise callback runs before a timer
- **THEN** the conversation can show a step-by-step explanation and offer an interactive trace of a separate example with step forward, back and reset controls
- **AND** opening or closing the trace keeps the question and draft intact and earns no credit

#### Scenario: Read history

- **WHEN** a demonstration streams, is interrupted, appears in restored history, changes revision or is copied into a fork
- **THEN** it does not start or resume automatically, and launch approval for an earlier revision or another conversation does not transfer

#### Scenario: No supported execution environment

- **WHEN** the learner declines launch or the client cannot guarantee isolation
- **THEN** the same instructional point is available as accessible text and the lesson can continue without executable content

### Requirement: No ambient authority

An illustration MUST NOT access application state, credentials, learner submissions, hidden answers, device services, persistent storage, external communication or privileged actions. The host MUST enforce isolation independently of model output. Ordinary message content and learner or exercise code MUST remain non-executable.

#### Scenario: Forged application action

- **WHEN** an illustration sends an event purporting to submit a response, record a grade, request tools, open a destination or change the graph
- **THEN** no such action occurs and the host rejects the event without exposing application data

#### Scenario: Unauthorized material

- **WHEN** a test is concealed or source access was withdrawn
- **THEN** neither the illustration nor its alternative may disclose restricted content; no stale launch or cached copy restores access

### Requirement: Bounded lifetime and user control

The host SHALL limit resource use and provide independent stop and accessible fallback controls. Leaving the session, losing access or exceeding a limit MUST end execution without damaging the conversation. Restart requires fresh launch.

#### Scenario: Unresponsive illustration

- **WHEN** an illustration stops responding or exceeds the resource budget
- **THEN** the host terminates the instance, reports why it stopped and returns the learner to the static explanation with a usable conversation

#### Scenario: Stop with keyboard or touch

- **WHEN** a learner using reduced motion opens, steps through and closes an illustration
- **THEN** there is no automatic playback, the host stop control remains reachable independently of the illustration and focus returns to the launch location
