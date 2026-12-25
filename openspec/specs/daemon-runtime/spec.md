# daemon-runtime Specification

## Purpose

Defines the executable daemon boundary: one local runtime process that owns the sync sequencer, plugin host, LLM gateway and settings projections, and serves authenticated WebSocket clients without giving them direct write access to state.

## Requirements

### Requirement: Runtime composes core services once

The daemon runtime SHALL create exactly one shared sync sequencer, one sync delivery router, one plugin host, one LLM gateway and settings router, and the LLM sync projections for each runtime instance. All sync resources and transactions registered with the runtime MUST use the shared sequencer so sync ids are globally ordered. The runtime MUST start with no configured providers, no installed plugins, and no network access.

#### Scenario: Empty runtime starts

- **WHEN** the runtime starts with an empty data directory and no provider configuration
- **THEN** it listens on the configured loopback address, exposes empty LLM projections and an empty plugin snapshot, and does not perform network calls or spawn provider/harness processes

#### Scenario: Shared ordering across resources

- **WHEN** changes commit to two different runtime resources
- **THEN** each change receives a distinct increasing global sync id from the shared sequencer

#### Scenario: Pluggable resource and transaction registration

- **WHEN** a core module registers a sync resource or sync transaction before or after startup
- **THEN** the runtime routes matching requests to it without transport changes, and rejects duplicate registrations with a conflict error

### Requirement: Authenticated local WebSocket handshake

The runtime SHALL accept WebSocket connections only on its configured interface and SHALL authenticate each connection before routing any state request, setting mutation, or subscription. Authentication MUST use the first `runtime.hello` message with the runtime token and a supported protocol version. Unauthenticated or incompatible connections MUST receive a structured error and be closed without reading or mutating daemon state.

#### Scenario: Valid handshake

- **WHEN** a client connects and sends `runtime.hello` with the configured token and supported protocol version
- **THEN** the runtime returns `runtime.welcome` with the negotiated protocol version, server version, and connection id

#### Scenario: Invalid token

- **WHEN** a client sends `runtime.hello` with a missing or wrong token
- **THEN** the runtime returns an `unauthorized` error envelope and closes the connection without routing the request

#### Scenario: Unsupported protocol version

- **WHEN** a client sends a supported handshake type with an unsupported protocol version
- **THEN** the runtime returns an `unsupported` error with a protocol-version domain code and closes the connection

#### Scenario: Origin rejected

- **WHEN** a browser connection presents an origin outside the configured allowlist
- **THEN** the runtime rejects the upgrade before accepting the WebSocket connection

#### Scenario: Handshake timeout

- **WHEN** a connection does not complete authentication within the configured timeout
- **THEN** the runtime closes it without affecting other connections or daemon state

### Requirement: Bounded and safe runtime frames

The runtime SHALL enforce a maximum inbound frame size and reject malformed JSON or unknown runtime message variants with a structured error. Unexpected handler failures MUST be reported internally and returned as a generic `internal` error without stack traces, secrets, or internal paths. One bad frame or connection MUST NOT stop the runtime or affect other connections.

#### Scenario: Malformed frame

- **WHEN** an authenticated client sends malformed JSON or a message missing required fields
- **THEN** the runtime returns an `invalid_request` or `too_large` error when a request id is available, leaves state unchanged, and keeps the connection usable

#### Scenario: Oversized frame

- **WHEN** a client sends a frame larger than the configured limit
- **THEN** the runtime rejects it with `too_large` and does not parse or dispatch it as a state request

#### Scenario: Unknown message variant

- **WHEN** an authenticated client sends an unknown message type
- **THEN** the runtime returns a structured `invalid_request` error rather than guessing a route

#### Scenario: Handler internal failure

- **WHEN** a route handler throws an unexpected error
- **THEN** the runtime reports the error through its injected error sink and returns a generic `internal` envelope to the client

### Requirement: Request and transaction routing

After authentication, the runtime SHALL route sync requests by resource prefix to registered resources, sync transaction requests by transaction prefix to registered transaction handlers, LLM settings requests to the settings router, and runtime control messages to the control handler. Routed messages MUST use the existing response message types and structured envelopes. Requests before authentication MUST NOT be routed.

#### Scenario: Sync snapshot and live subscription

- **WHEN** an authenticated client sends a resource sync request with subscription metadata
- **THEN** the runtime authorizes the request, returns the existing snapshot/delta response with a host-assigned subscription id, and delivers later live updates only to that connection

#### Scenario: Registered transaction

- **WHEN** an authenticated client submits a registered sync transaction
- **THEN** the runtime authorizes it, applies it at most once per client and transaction id, returns the accepted sync id or structured rejection, and publishes resulting updates through the resource's backend

#### Scenario: LLM settings request

- **WHEN** an authenticated local client sends an `llm.settings.request`
- **THEN** the runtime routes it to the settings router as the authenticated local administrator, returns the matching `llm.settings.response`, and publishes resulting projection updates

#### Scenario: Pre-authentication state request

- **WHEN** a connection sends any sync, transaction, or settings request before a successful handshake
- **THEN** the runtime rejects it with `unauthorized` and does not read or mutate state

### Requirement: Connection-scoped subscriptions and cleanup

Live delivery SHALL be bound to the originating connection. When a client releases a subscription with `runtime.unsubscribe`, the runtime MUST release that subscription owner and stop sending its updates; other subscriptions on the same connection MUST remain active. When a connection closes or times out, all of its subscriptions MUST be detached and its owners released so backend subscriptions stop when no clients remain.

#### Scenario: Unsubscribe one subscription

- **WHEN** a client sends `runtime.unsubscribe` for one of its subscription ids
- **THEN** the runtime releases only that owner, returns an acknowledgement, and continues delivering updates for other subscriptions on the connection

#### Scenario: Connection close cleanup

- **WHEN** an authenticated connection closes
- **THEN** all subscriptions owned by that connection are released, backend detach callbacks run for partitions with no remaining subscribers, and late live frames are not sent to the closed socket

#### Scenario: Subscription id isolation

- **WHEN** a client requests unsubscribe for a subscription owned by another connection or that does not exist
- **THEN** the runtime does not release another connection's subscription and returns a structured error

### Requirement: Graceful runtime shutdown

The runtime SHALL stop accepting new connections, close active client connections, release subscriptions, stop the plugin host, shut down the LLM gateway and its timers/processes, drain and close sync projections and stores, and stop the WebSocket server within a bounded time. Shutdown MUST be idempotent and later mutating operations MUST fail with an unavailable error.

#### Scenario: Shutdown with active clients

- **WHEN** the runtime stops while authenticated clients have active subscriptions and pending work
- **THEN** each connection is closed, subscriptions and handlers are cleaned up, owned resources are released, and the listener stops accepting connections

#### Scenario: Repeated shutdown

- **WHEN** runtime shutdown is requested more than once
- **THEN** the same shutdown outcome is returned and cleanup is not repeated concurrently

### Requirement: Daemon process entry

The daemon package SHALL expose a process entry point that reads runtime configuration from environment and data-directory defaults, creates or loads the local token file with restrictive permissions, starts the runtime, and handles termination signals by performing graceful shutdown.

#### Scenario: First start creates token

- **WHEN** the daemon process starts with a fresh data directory and no injected token
- **THEN** it creates a 0600 token file under the runtime data directory, starts listening, and does not print the token to logs

#### Scenario: Termination signal

- **WHEN** the daemon process receives SIGINT or SIGTERM
- **THEN** it stops accepting clients, closes active connections, shuts down owned services, and exits successfully

### Requirement: Local IPC endpoint

The daemon SHALL support a local IPC endpoint selected at startup: a Unix domain socket on POSIX systems or a named pipe on Windows. The endpoint MUST be reachable only by the current user, MUST serve the same authenticated runtime protocol as a loopback TCP listener, and MUST NOT weaken handshake, frame, origin or shutdown rules. Existing loopback TCP configuration SHALL remain supported.

#### Scenario: Authenticated client over the local endpoint

- **WHEN** a local client connects to the daemon's IPC endpoint and completes the runtime handshake with the valid token
- **THEN** the daemon serves requests, transactions and subscriptions over that connection exactly as over a loopback TCP connection

#### Scenario: Unauthenticated client over the local endpoint

- **WHEN** a local client connects to the IPC endpoint but presents a missing or wrong token
- **THEN** the daemon returns an unauthorized error, closes the connection and does not route state requests

#### Scenario: Cross-user access denied

- **WHEN** another operating-system user attempts to connect to the daemon's IPC endpoint
- **THEN** the connection is refused by endpoint permissions before any runtime message is exchanged

#### Scenario: Loopback TCP still works

- **WHEN** the daemon starts with an explicit loopback host and port configuration
- **THEN** it accepts authenticated WebSocket clients on that address as before and still enforces the configured origin policy

### Requirement: Local instance record

The daemon SHALL write an owner-only local instance record atomically for its data directory once it accepts connections. The record SHALL contain the process id, start time, endpoint, protocol version, server version and whether the daemon is managed by the desktop host, and MUST NOT contain the runtime token. A clean shutdown SHALL remove the record; a stale record whose process is no longer alive MUST NOT block startup and SHALL be replaced.

#### Scenario: Record published on readiness

- **WHEN** the daemon starts listening and accepts connections
- **THEN** an owner-only instance record for its data directory describes the running process, endpoint and versions

#### Scenario: Clean shutdown removes the record

- **WHEN** the daemon completes a graceful shutdown
- **THEN** the instance record for its data directory is removed

#### Scenario: Stale record is replaced

- **WHEN** the daemon starts for a data directory whose instance record names a process that is no longer alive
- **THEN** the daemon starts normally and replaces the stale record with its own

#### Scenario: Record contains no token

- **WHEN** the instance record is read
- **THEN** it contains no runtime token or other secret

### Requirement: Single live daemon per data directory

A second daemon process for the same data directory SHALL fail to start with a clear error while a live daemon instance exists for that data directory, preventing two writers on the same state.

#### Scenario: Second daemon refused

- **WHEN** a daemon is started for a data directory that already has a live daemon instance
- **THEN** the new process reports that the data directory already has a running daemon and exits without opening its stores

#### Scenario: Start after crash

- **WHEN** the previous daemon process died without removing its instance record and a new daemon starts for the same data directory
- **THEN** the new daemon replaces the stale record and starts normally

### Requirement: Authenticated graceful shutdown request

An authenticated client SHALL be able to request graceful shutdown of the running daemon over its runtime connection. The daemon SHALL acknowledge the request, then stop accepting connections, release subscriptions and owned resources, stop within the bounded shutdown time, remove its instance record and exit successfully. An unauthenticated connection MUST NOT be able to trigger shutdown.

#### Scenario: Authenticated shutdown request

- **WHEN** an authenticated client sends the runtime shutdown request
- **THEN** the daemon acknowledges it, performs graceful runtime shutdown, removes its instance record and exits successfully

#### Scenario: Unauthenticated shutdown attempt

- **WHEN** a connection sends the runtime shutdown request before a successful handshake
- **THEN** the daemon returns an unauthorized error, keeps running and does not begin shutdown

#### Scenario: Shutdown request during active work

- **WHEN** an authenticated client requests shutdown while other connections hold subscriptions and in-flight work
- **THEN** active work settles or is cancelled within the bounded shutdown time, connections close and no owned process or timer remains
