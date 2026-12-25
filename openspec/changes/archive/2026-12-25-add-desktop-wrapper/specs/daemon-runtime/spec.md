# Spec Delta

## ADDED Requirements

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
