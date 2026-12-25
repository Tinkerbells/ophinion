# Spec Delta

## ADDED Requirements

### Requirement: Desktop bridge transport

The client transport SHALL accept a desktop-provided connection channel as an alternative to a WebSocket endpoint and preserve the same observable contract: authenticated handshake, request correlation and timeouts, bounded pending requests, live subscription routing, reconnect with capped backoff, and disposal. The channel MUST NOT require a browser WebSocket URL or HTTP origin. Channel failures and closures SHALL map to the same structured retryable unavailable errors as socket failures.

#### Scenario: Handshake and request over the bridge

- **WHEN** a caller creates a client transport over the desktop bridge channel with a valid token and sends a sync request
- **THEN** the transport completes the runtime handshake over the channel, sends the request with a request id and resolves with the response payload

#### Scenario: Request before the channel is ready

- **WHEN** a caller sends a request before the bridge channel completes its handshake or while it is disconnected
- **THEN** the request rejects with a retryable unavailable error rather than being queued for later delivery

#### Scenario: Channel close rejects pending requests

- **WHEN** the bridge channel closes while requests are pending
- **THEN** all pending requests reject with a retryable unavailable error, pending timers are released and the transport reports a reconnecting status

#### Scenario: Reconnect over the bridge

- **WHEN** the desktop host makes the channel available again after a close
- **THEN** the transport reconnects with capped backoff, re-authenticates and restores subscriptions under the existing reconnect contract

#### Scenario: Disposal closes the bridge session

- **WHEN** the caller disposes the transport
- **THEN** the bridge session is closed, no further channel messages are sent, and reconnect attempts, request timers and listeners are released
