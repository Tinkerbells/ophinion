# Spec Delta

## ADDED Requirements

### Requirement: Managed workspace program authoring provisioning

When a daemon-managed task is granted workspace access and the program authoring tool group, the
gateway SHALL provision the CLI and shipped authoring guidance in that workspace with a task-scoped
endpoint and credential supplied only through the task environment. It MUST NOT expose the owner
runtime token or permit owner-only operations in task mode.

#### Scenario: Granted workspace receives CLI and guidance

- **WHEN** a harness task with workspace access and the program authoring tool grant starts
- **THEN** its workspace exposes the CLI and the authoring guidance, and its process environment carries only the task-scoped endpoint and credential

#### Scenario: No grant means no task credential

- **WHEN** a task has workspace access but no program authoring tool grant
- **THEN** no task credential permits program check, apply or export, and such CLI commands fail with a permission error without changing daemon state

#### Scenario: Task credential cannot act as owner

- **WHEN** a managed task inspects its workspace environment or runs an owner-only CLI command such as daemon shutdown
- **THEN** the owner token is absent from the workspace files, environment, arguments and logs and the task credential is refused for operations outside its grant

#### Scenario: Authoring guidance matches shipped skill

- **WHEN** a managed task workspace is provisioned for program authoring
- **THEN** its guidance matches the same authoring skill shipped with the CLI and describes the document schema, lint → check → apply workflow and ban on direct state access

### Requirement: Task CLI policy, audit and revocation

Task-mode CLI operations SHALL execute through the core tool catalog and remain subject to the
task's grant, permission policy, budget, deadline and audit. A denied, timed-out or revoked call
MUST leave daemon state unchanged, and ending, cancelling or revoking the task grant MUST stop
authorizing further CLI commands.

#### Scenario: Granted task applies through core tools

- **WHEN** a harness task runs check and an approved apply through the provisioned CLI
- **THEN** the calls execute through the core tool catalog, are audited against the task and return the daemon result including the change summary

#### Scenario: Permission policy applies to task CLI apply

- **WHEN** a task uses an unmatched permission policy of `ask` or `deny` and its CLI invokes an unapproved program apply
- **THEN** the task pauses in awaiting permission or is denied according to policy, and a denied or timed-out apply leaves graph state unchanged

#### Scenario: Revocation stops task CLI access

- **WHEN** the user revokes the program authoring grant or the task is cancelled or ends
- **THEN** further CLI commands with that task credential are refused as unauthorized and no additional state changes are accepted
