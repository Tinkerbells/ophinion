# Spec Delta

## Purpose

Defines the local device-owner CLI as an authenticated client of the Ophinion daemon for program
authoring and inspection, with stable machine output, safe credential handling and a strict ban on
direct state access.

## ADDED Requirements

### Requirement: Local owner CLI over the authenticated daemon endpoint

The CLI SHALL connect to the local daemon as an ordinary authenticated runtime client, resolving
the data directory and local endpoint from explicit options, environment or owner-only runtime
files. It MUST perform the standard runtime handshake before reading or changing state, MUST NOT
start or stop a daemon implicitly, and MUST report a clear unavailable result naming the endpoint
and data directory when no compatible daemon is reachable.

#### Scenario: Authenticated owner command

- **WHEN** the owner runs a state-reading or state-changing CLI command while a compatible daemon is listening for the data directory
- **THEN** the CLI completes the standard authenticated handshake and receives the daemon result

#### Scenario: No daemon is running

- **WHEN** a command requiring the daemon runs and no daemon is listening
- **THEN** the CLI exits with the unavailable status, names the endpoint and data directory, and leaves all state files unchanged

#### Scenario: Authentication is refused

- **WHEN** the CLI presents a missing or invalid credential
- **THEN** it reports an unauthorized failure without printing the credential and leaves state unchanged

#### Scenario: Explicit data directory

- **WHEN** the owner passes a data directory option or environment override
- **THEN** the CLI resolves the endpoint, instance record and credential for that directory instead of the default

### Requirement: CLI commands and machine-readable results

The CLI SHALL provide `program lint`, `program check`, `program apply`, `program export`,
`graph show` and `daemon status`. Commands MUST support machine-readable JSON output with stable
field names, bounded messages and stable exit statuses distinguishing success, invalid input or
validation failure, daemon refusal or conflict, and unavailable or unauthorized access.

#### Scenario: JSON result for agent consumption

- **WHEN** an agent runs a command with JSON output enabled
- **THEN** stdout contains one valid JSON document with the command status, structured errors and result fields without progress noise

#### Scenario: Distinct failure statuses

- **WHEN** commands fail for invalid input, daemon refusal and daemon unavailability
- **THEN** each returns its distinct documented exit status and a machine-readable error code

#### Scenario: Lint works without a daemon

- **WHEN** the owner runs `program lint` while no daemon is running
- **THEN** the command validates the document offline and succeeds or fails without an endpoint error

#### Scenario: Commands requiring a live daemon

- **WHEN** the owner runs `program check`, `program apply`, `program export`, `graph show` or `daemon status` without a reachable compatible daemon
- **THEN** the command fails with the unavailable status rather than producing invented empty state

#### Scenario: Output contains no secrets

- **WHEN** any command succeeds or fails
- **THEN** its output and logs omit the runtime token, credentials and internal stack traces

### Requirement: No direct state access

The CLI MUST NOT read, parse or modify the learning journal, snapshots, daemon database, settings
stores or backups directly. It MAY read the owner-only endpoint metadata and runtime credential
needed for authentication, and every state-changing operation MUST be submitted to the daemon as
an authenticated protocol request that the daemon validates and records.

#### Scenario: Stopped daemon blocks mutation

- **WHEN** the owner runs `program apply` while the daemon is stopped
- **THEN** the journal and database files remain unchanged and the command reports the unavailable daemon

#### Scenario: Concurrent changes stay daemon-validated

- **WHEN** another client changes the graph between the CLI reading state and submitting an apply
- **THEN** the daemon revalidates the apply against the current graph and returns a refusal or updated result instead of accepting stale CLI validation

#### Scenario: No direct storage path in command behavior

- **WHEN** the CLI is inspected for state access
- **THEN** its program, graph and export commands depend on daemon protocol responses rather than opening journal, snapshot or database files

### Requirement: Scoped task-mode credential

When invoked inside a daemon-managed LLM task workspace, the CLI SHALL use the task-scoped
credential and endpoint supplied for that task instead of the owner runtime token file. Commands
outside the task's granted operations or awaiting permission MUST fail, pause or be denied according
to the task's policy, and a revoked or ended task credential MUST stop authorizing commands.

#### Scenario: Task-mode command uses task credential

- **WHEN** a managed task with the program authoring tool grant runs a permitted CLI command
- **THEN** the CLI authenticates with the task credential and the call is subject to the task's audit and permission policy

#### Scenario: Ungranted task command refused

- **WHEN** a managed task runs a CLI command outside its granted operations
- **THEN** the CLI returns a permission refusal and daemon state is unchanged

#### Scenario: Task mode ignores owner token file

- **WHEN** the CLI runs in task mode and the owner runtime token file also exists on the machine
- **THEN** it does not read or use the owner token and cannot perform owner-only operations

#### Scenario: Revoked task credential

- **WHEN** the task ends, is cancelled or loses its grant and the CLI tries another command
- **THEN** the command is refused as unauthorized and no state is changed
