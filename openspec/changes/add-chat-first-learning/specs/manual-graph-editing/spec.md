# Spec Delta

## MODIFIED Requirements

### Requirement: Shared explicit learning connection

Graph SHALL use the same explicit, session-only daemon connection as chat study and diagnostics. On web and native, opening a learning destination MUST NOT connect automatically, and connecting from one destination MUST make the confirmed graph and plan available to all of them.

#### Scenario: Connect from Graph

- **WHEN** a learner opens Graph while disconnected and connects with a valid endpoint and token
- **THEN** the Graph loads the daemon's confirmed graph and switching to study or diagnostics in chat keeps the same connection without another handshake

#### Scenario: Disconnect with pending work

- **WHEN** a learner requests disconnect or a replacement connection while a graph write is pending
- **THEN** the request is refused with a safe explanation and the pending write is not silently forgotten

#### Scenario: Credentials stay in memory

- **WHEN** a learner enters a token to connect
- **THEN** the token is cleared from the form after handoff and never appears in navigation, saved preferences, DOM diagnostics or logs
