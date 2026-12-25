# Spec Delta

## ADDED Requirements

### Requirement: Confirmed task transitions

Only durable transitions SHALL be shown as confirmed. Storage failure MUST expose a recovery reason, suspend admission and preserve manual learning.

#### Scenario: Launch write fails

- **WHEN** the running transition cannot be saved
- **THEN** no provider starts and accepted work remains recoverable without a phantom running task

#### Scenario: Completion write fails

- **WHEN** a result cannot be persisted
- **THEN** no success is acknowledged and recovery does not repeat an uncertain external effect

#### Scenario: Storage restored

- **WHEN** storage becomes writable again
- **THEN** confirmed state is reconciled before admission resumes

### Requirement: Restart admission and retry timing

Recovery SHALL preserve eligible accepted work independently of ready capacity. Retry delays MUST survive restart without extending deadlines or resetting attempt counts.

#### Scenario: Full queue

- **WHEN** ready capacity was full alongside active and delayed tasks at restart
- **THEN** eligible tasks resume within concurrency bounds without overflow failures or duplicate scheduling

#### Scenario: Backoff interrupted

- **WHEN** restart occurs before the next retry is due
- **THEN** no attempt starts early and due work becomes eligible once

#### Scenario: Expired work

- **WHEN** the deadline passes before a recovered retry can start
- **THEN** the task fails explicitly without another provider call
