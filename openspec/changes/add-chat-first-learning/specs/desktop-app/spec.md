# Spec Delta

## MODIFIED Requirements

### Requirement: Desktop learning connection source

In a desktop build, learning destinations SHALL obtain their daemon connection through the desktop host bridge and MUST NOT require the learner to enter a WebSocket endpoint or runtime token. The desktop renderer MUST NOT require a direct loopback WebSocket connection, and the restrictive application content security policy SHALL remain unchanged.

#### Scenario: Desktop learning destination connects

- **WHEN** the desktop application is open with a compatible local daemon ready and the learner starts learning in chat
- **THEN** The session loads the confirmed graph and plan over the host bridge without showing an endpoint or token form and without opening a direct loopback WebSocket connection

#### Scenario: Existing web and native behavior

- **WHEN** a client without the desktop host bridge opens a learning destination
- **THEN** the explicit session-only endpoint and token connection remains available and the client does not auto-connect

### Requirement: Shared bridge connection per window

The desktop host bridge SHALL provide one authenticated daemon connection per application window for shell status and learning destinations. Opening, switching or reopening learning destinations MUST NOT open an additional daemon session or repeat the handshake, and closing the window SHALL release the shared session.

#### Scenario: Switching learning destinations

- **WHEN** the desktop window has an authenticated bridge connection and the learner starts learning in chat and then switches to another learning destination
- **THEN** the daemon observes one authenticated session for that window and no second handshake occurs

#### Scenario: Window close releases connection

- **WHEN** the learner closes the desktop window
- **THEN** the shared bridge session closes and the daemon releases its subscriptions
