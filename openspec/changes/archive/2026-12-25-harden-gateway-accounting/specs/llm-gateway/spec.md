# Spec Delta

## ADDED Requirements

### Requirement: Admission at each provider call

Every gateway-controlled provider call SHALL respect the latest recorded daily spend and remaining task limits, including tool continuations, retries, repairs and fallbacks. Reported usage MUST count exactly once across cancellation, task retention and restart. Unknown cost MUST remain distinguishable from zero.

#### Scenario: Final output token consumed

- **WHEN** a tool turn consumes exactly the remaining output allowance
- **THEN** no further generation starts and the caller receives `llm_budget_exhausted`

#### Scenario: Full repair cost

- **WHEN** a repair prompt fits alone but the complete request exceeds the input allowance
- **THEN** the repair is refused before contacting the provider

#### Scenario: Concurrent daily limit

- **WHEN** another task reaches the daily cap while a task waits for a tool
- **THEN** no subsequent model turn starts until the cap is raised or the period resets

#### Scenario: Restart with partial usage

- **WHEN** a cancelled task with reported spend is pruned and the daemon restarts that day
- **THEN** the reported spend still counts once and any unpriced calls remain unknown

### Requirement: Reliable task observation

Accepted live subscriptions SHALL survive historical event eviction until release, terminal delivery or shutdown. The local daemon MUST emit bounded structured task outcomes without task content.

#### Scenario: Queued subscriber

- **WHEN** a subscribed task waits behind more tasks than the event history retains
- **THEN** its subscriber still receives the terminal outcome once

#### Scenario: Default runtime

- **WHEN** a task finishes in the standard local daemon
- **THEN** a structured outcome includes provider, model, duration, usage and tool counts without prompts, arguments, results or secrets
