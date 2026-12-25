# client-transport Specification

## Purpose

Defines the client-side WebSocket adapter that implements the existing sync host seam, authenticates with the daemon runtime, multiplexes requests and live subscriptions, and reports connection state so synced stores can recover without polling.

## Requirements

### Requirement: WebSocket host implements the sync host seam

The client package SHALL provide a framework-agnostic `SyncHost` implementation over a WebSocket using the runtime handshake and message contract. It MUST send `runtime.hello` on connect, wait for `runtime.welcome` before issuing state requests, and MUST NOT expose MobX or React dependencies in the transport module.

#### Scenario: Authenticated request

- **WHEN** a client host connects with a valid url and token and a caller sends a sync request
- **THEN** the host completes the handshake, sends the request with a request id, and resolves with the response payload

#### Scenario: Routed error envelope preservation

- **WHEN** a routed response payload carries a structured error envelope
- **THEN** the host resolves that payload unchanged so the sync registry or settings client maps it according to its own contract; transport failures such as `runtime.error`, timeout, and disconnect reject with `SyncRpcError`

#### Scenario: Request before connection

- **WHEN** a caller sends a request before the handshake is complete or while disconnected
- **THEN** the host rejects it with a retryable `unavailable` error rather than queuing it for later delivery

### Requirement: Request correlation, timeouts, and bounds

The host SHALL assign a request id when absent, correlate responses by request id, enforce a bounded request timeout, and bound the number of concurrently pending requests. Late responses after timeout MUST be ignored. Transport failures MUST reject every pending request and must not leak raw socket errors or tokens.

#### Scenario: Request timeout

- **WHEN** a request receives no matching response within its timeout
- **THEN** the request rejects with a timeout error and a later response with the same id is ignored

#### Scenario: Disconnect rejects pending requests

- **WHEN** the socket closes while requests are pending
- **THEN** all pending requests reject with a retryable unavailable error and are removed from the pending table

#### Scenario: Pending request cap

- **WHEN** the pending request count reaches the configured maximum
- **THEN** a new request rejects immediately with an unavailable error instead of growing unbounded memory

### Requirement: Live subscription multiplexing

The host SHALL route live frames to the matching subscription observer by subscription id, deliver snapshots and updates through the existing observer callbacks, and reject subscription attempts when the initial response lacks a subscription id or carries an error. Updating one subscription MUST NOT affect other subscriptions.

#### Scenario: Initial snapshot and update

- **WHEN** a subscription request returns a snapshot with a subscription id
- **THEN** the observer receives the snapshot frame and subsequent live update frames for that subscription id

#### Scenario: Unknown subscription frame

- **WHEN** the host receives a live frame for an unknown or released subscription id
- **THEN** it ignores the frame without invoking any observer

#### Scenario: Subscription release

- **WHEN** the caller releases a subscription
- **THEN** the host removes the local observer, sends `runtime.unsubscribe` for its subscription id, and ignores later frames for that id

### Requirement: Reconnect and status reporting

The host SHALL reconnect after transport loss with capped exponential backoff, re-authenticate, and expose connection status to callers so a store registry can mark slices stale on disconnect and restore subscriptions on reconnect. Reconnect MUST reset backoff on a successful handshake, and explicit disposal MUST stop reconnect attempts and timers.

#### Scenario: Reconnect restores connection

- **WHEN** the socket closes after a successful connection
- **THEN** the host reports a reconnecting status, retries with growing capped delays, authenticates again on success, and reports connected

#### Scenario: Backoff cap

- **WHEN** repeated connection attempts fail
- **THEN** retry delays increase up to the configured maximum and do not exceed it

#### Scenario: Disposal stops reconnect

- **WHEN** the caller disposes the host while a reconnect timer or socket is active
- **THEN** the host closes the socket, cancels the retry, rejects pending work, removes status listeners, and never reconnects again

#### Scenario: Registry reconnect integration

- **WHEN** the host reports a connection loss and later a reconnect
- **THEN** a `SyncedStoreRegistry` using the host marks its cached slices stale, restores active subscriptions, and only reports ready after catch-up completes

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
