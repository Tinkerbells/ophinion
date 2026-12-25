# Spec Delta

## ADDED Requirements

### Requirement: Runtime client task access

An authenticated local runtime client SHALL submit a bounded LLM task, query its status/result and cancel it through the daemon command surface, using the same validation, routing, idempotency, grant, persistence and cancellation semantics as other callers. Submission without `llm.generate` MUST fail with `unauthorized`; queries and cancellation MUST be limited to the task owner or an explicit local administrator. Runtime access MUST NOT imply tool grants.

#### Scenario: Authenticated client submits and collects a task

- **WHEN** an authenticated runtime client with `llm.generate` submits a valid chat task with its budget and deadline
- **THEN** the daemon accepts one task, returns its task identifier and status, and the same client can query the terminal result or cancel it while active

#### Scenario: Missing generation grant

- **WHEN** an authenticated runtime client without `llm.generate` submits a task
- **THEN** the submission fails with `unauthorized`, nothing is queued and no provider is contacted

#### Scenario: Cancellation stops provider work

- **WHEN** the owning client cancels a running runtime-submitted task
- **THEN** the gateway cancels the task, terminates the provider or harness work and reports a cancelled result rather than a successful answer

#### Scenario: Access does not imply tools

- **WHEN** a runtime client submits a task that requests tools without the required tool grants and consents
- **THEN** the task is refused or runs without tools under the existing grant and policy rules and never receives unrequested tool access

### Requirement: Explicit task route selection

Task submission MAY name an explicit provider configuration and model for that task. The gateway MUST validate that the configuration is enabled and the model is available or explicitly allowed by the existing route rules, apply the same capability, grant and tool-policy checks as configured routes, and capture the resolved route on the task so later routing changes affect only new tasks. When no explicit route is supplied, the configured purpose or default route MUST be used.

#### Scenario: Explicit provider and model

- **WHEN** an authorized caller submits a task naming an enabled provider configuration and an available model
- **THEN** the gateway routes that task only to the named provider and model and records that route on the task

#### Scenario: Invalid explicit route

- **WHEN** a caller names a missing, disabled or incompatible provider or an unavailable model
- **THEN** the submission fails with a structured routing error before any provider is called

#### Scenario: Default route fallback

- **WHEN** a caller submits a task without an explicit route
- **THEN** the gateway uses the configured purpose route or the default route as before
