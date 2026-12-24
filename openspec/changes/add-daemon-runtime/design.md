# Design

## Context and boundaries

The runtime is the executable seam between daemon-owned services and clients. It owns process composition, transport authentication, connection lifecycle, route dispatch and shutdown; it does not own learning-domain state or UI. Existing sync, plugin-host and LLM modules stay independently testable and are composed through narrow interfaces.

Files added by this change:

- `packages/protocol/src/runtime/{descriptor.ts,schemas.ts,index.ts}` — zero-Zod control contract and structural Zod schemas.
- `packages/daemon/src/runtime/{server.ts,connection.ts,routes.ts,composition.ts,main.ts,index.ts}` — WebSocket server, per-connection state, route tables, composition root, process entry and exports.
- `packages/client/src/transport/{web-socket-host.ts,index.ts}` — real `SyncHost` adapter and status reporting.
- Tests alongside the new modules, plus `packages/daemon/src/runtime/runtime.integration.test.ts`.

No Paseo runtime server code is copied. New files carry the project copyright header when appropriate; no third-party provenance entry is required for original runtime code.

## Runtime protocol

Messages are JSON text frames. Client requests use the existing flat request style for sync, settings, and transactions:

- `runtime.hello` (`requestId`, `clientId`, `token`, `protocolVersion`) → `runtime.welcome` payload `{ requestId, protocolVersion, serverVersion, connectionId }`.
- `runtime.ping` (`requestId`, optional `sentAt`) → `runtime.pong` payload `{ requestId, sentAt?, receivedAt }`.
- `runtime.unsubscribe` (`requestId`, `subscriptionId`) → `runtime.unsubscribe.response` payload `{ requestId, released: true }` or a structured error.
- `runtime.error` payload `{ requestId?, error: SyncErrorEnvelope }` for transport/control failures.
- Existing sync requests/responses, sync transactions, and `llm.settings.request`/`llm.settings.response` keep their current message shapes.

The protocol version is `RUNTIME_PROTOCOL_VERSION = 1`. A `runtime.hello` with another version returns `unsupported` with `domainCode: 'protocol_version'` and closes the connection. Schemas are structural: unknown optional object keys are stripped, ids and versions are bounded, and malformed frames are rejected before dispatch. The runtime protocol module imports only types/constants and never imports Zod at runtime; schemas live in the schema module. The package exports `./runtime`, `./runtime/descriptor`, and `./runtime/schemas` so thin clients import only the descriptor while the daemon uses schemas for wire validation.

## Daemon manifest and authentication

`createDaemonRuntime(options)` constructs all core services once:

1. `SyncSequencer` and `createInMemorySyncDelivery({ send })`, where `send(message, source)` writes to the connection registered for `source`.
2. LLM stores and gateway: `SecretStore`, `ConfigStore`, `GrantStore`, `PermissionEngine`, `WorkspaceManager`, `TaskStore`, `TaskQueue`, `ProviderRegistry` with built-in registrations, `ToolRegistry`, `McpManager`, `BuiltinWebTools`, `LlmGateway`, `LlmSyncProjections`, and the LLM settings router. Stores are loaded/recovered during startup; the runtime starts with empty configuration and performs no network/provider work until a request or task needs it.
3. `PluginHost` with `hostVersion`, a plugin data root under the runtime data directory and an optional `services` map supplied by the embedder. The runtime closes it during shutdown. `RoutingService` takes a fixed `RoutingEnvironment`; the composition root keeps a routing snapshot/cache updated on startup and on settings changes (a settings hook or an explicit update around `setRouting`) and supplies it through `LlmGatewayOptions.getRoutingConfig`.
4. Resource and transaction registries. Five LLM sync resources are registered automatically from `LlmSyncProjections`; additional core modules can register their own descriptors before or after `start` with duplicate-prefix conflicts rejected.

The daemon accepts one authenticated local user. If no token is injected, the process entry creates `<dataDir>/runtime/token` with a 32-byte random base64url token, mode 0600 under a 0700 directory, and reuses it on later starts. A token file readable by group or others is rejected with an explicit startup error. Comparisons hash both values with SHA-256 and use `timingSafeEqual`; tokens are never logged or included in errors.

The server binds `127.0.0.1` by default. It uses an HTTP server with `ws` in `noServer` mode so the upgrade handler can reject disallowed browser origins before a WebSocket is created. Default browser origins are `http` or `https` loopback origins on `localhost`, `127.0.0.1`, or `::1` at any port (covering Expo dev-server ports); requests without `Origin` (native and Node clients) are allowed, and an explicit allowlist option replaces the default. Origin rejection returns HTTP 403. Authentication with the runtime token is always required, including for loopback clients, so a broader loopback-port policy is defense in depth rather than the primary auth boundary.

Unauthenticated connections have a bounded handshake timeout (default 5s); any state request before successful `runtime.hello` returns `unauthorized` without touching a route. After authentication, the connection has a single `connectionId`, a `clientId`, and an `authenticated` flag. WebSocket pings run on an interval; a connection that misses pong deadlines is terminated.

## Frame bounds and error taxonomy

`ws` is configured with a hard `maxPayload` above the application frame limit so an oversized frame up to the hard bound can be answered with `too_large`; frames above the hard bound are closed with WebSocket code 1009. The application limit defaults to 1 MiB and is configurable. JSON parse failures, missing fields, unknown discriminators, and malformed control payloads map to `SyncErrorEnvelope` with `invalid_request`; oversized frames map to `too_large`; authentication failures to `unauthorized`; protocol versions to `unsupported`; duplicate route registration to `conflict`; closed runtime to `unavailable`; and unexpected handler failures are reported through the injected `onError` and returned as a generic `internal` envelope. No stack trace, token, secret, filesystem path, or provider body reaches a client.

## Routing and connection ownership

A `Map<string, ResourceRoute>` keys routes by request type (`<prefix>.sync.request`) and a `Map<string, TransactionRoute>` keys transactions by request type. LLM settings has a fixed handler. Every registered request, response and update type is tracked in one bounded ownership table; duplicate types or reserved control/settings types are rejected with a conflict error. A resource and a transaction may share a prefix (the common journal pattern) because their `.sync.*` and `.transaction.*` message types differ, while duplicate resources or duplicate transactions with the same prefix conflict.

For a sync request:

- create a `HandleSyncRequestOptions` with the resource/backend, shared delivery, `emitForSource` writing to the owning connection's send function, and `sourceSocket` set to the connection object;
- authorize as the authenticated local client (future resource routes can add narrower explicit checks);
- delegate to `handleSyncRequest`, which emits the existing response/update envelopes;
- bind responses and live updates to the connection; a response for a closed connection is dropped by the send function.

For a sync transaction:

- route by transaction request type to `createSyncTransactionHandler` configured with the route's authorize/commit callbacks; validate the request shape before passing it; write the returned `SyncTransactionEnvelope` to the originating connection. Idempotency is per handler instance and scoped by `clientId:transactionId`, matching the sync contract.

For `llm.settings.request`, call the existing settings router with context `{ callerId: 'local', admin: true }` and write the returned response as `llm.settings.response`. Request and response shapes are validated by the settings layer; the runtime never treats a settings request as a sync transaction.

For `runtime.unsubscribe`, search only `delivery.owners(connection)`. If the id is present, await its release and respond `{ requestId, released: true }`; otherwise return `not_found` without touching another connection's owners. Connection close calls `delivery.detachSource(connection)` so every owner is released and the backend detach callback runs when the last subscriber leaves. `delivery` itself is closed only during runtime shutdown.

## Bounded state and concurrency

State uses native collections with explicit caps where long-lived:

- `Map<object, Connection>` for connection lookup; one entry per socket, removed on close.
- `Map<string, ResourceRoute>` / `Map<string, TransactionRoute>` for routes, bounded by an option (default 256 each).
- Per-connection `Set<string>` of owned subscription ids or query by delivery owner; no unbounded arrays.
- Per-connection in-flight request tracking for optional diagnostics; sync handler already bounds buffered live frames and response size.
- Client transport uses `Map<string, PendingRequest>` with a default cap of 1024, `Map<string, SubscriptionEntry>` for subscriptions, `Set<StatusListener>` for status listeners, and `RetryPolicy` for capped backoff. No `Array.shift()` on hot paths.

Dispatch is asynchronous; handlers for separate connections run independently. Each connection serializes its hello/auth step before routing; after authentication, sync requests may run concurrently while the transaction handler owns idempotency. Errors from a background handler are caught and reported. Shutdown sets a closed flag, stops accepting upgrades, closes active sockets (which triggers detach), waits for tracked handler promises with a bounded timeout, then closes delivery, projections/stores, gateway, plugin host and HTTP/WebSocket servers once. Repeated shutdown returns the same promise.

## Client transport

`WebSocketSyncHost` implements the existing `SyncHost` interface without MobX/React imports. It accepts `url`, `token`, `clientId`, injectable WebSocket constructor/factory, request timeout (default 30s), pending cap (default 1024), reconnect policy (using existing `RetryPolicy` defaults), and status listener. It connects lazily or on construction as documented by the implementation; `connect()` and `dispose()` are idempotent.

On open it sends `runtime.hello`; only `runtime.welcome` marks the status connected. `request(message, responseType, options)` validates request ids and response types against runtime bounds, rejects immediately with `SyncRpcError` code `unavailable` when not connected, checks the pending cap, sends the frame, and resolves on a payload with the matching request id and response type. Routed response payloads, including ones carrying an `error` field, resolve unchanged: the existing sync registry and `LlmSettingsClient` own mapping those envelopes (as documented in `host.ts` and the settings client). Transport-level failures (`runtime.error`, timeout, disconnect, pending cap, handshake failures) reject with `SyncRpcError`. Unparseable or structurally malformed inbound frames are reported through `onError` and ignored; requests that cannot be correlated time out. Timeouts delete the pending entry; late responses are ignored.

`observe(request)` creates a subscription handle. The initial request starts when the first observer attaches (or immediately if already attached), validates `subscriptionId`, stores the observer map and calls `snapshot` with the initial payload; live updates route by `subscriptionId` to `update`. `release()` removes the local subscription/observer, sends `runtime.unsubscribe` best-effort when connected, and ignores later frames. Connection loss rejects pending requests with `unavailable`, notifies active subscription observers with `error` when present, clears transport state, and starts capped reconnect. On welcome after reconnect the host reports connected; consumers such as `SyncedStoreRegistry` handle `disconnected()`/`connected()` and reopen partitions through fresh `observe()` calls. There is no durable offline outbox.

Status values are `connecting | connected | reconnecting | closed`. Status listeners are isolated: a throwing listener is reported and does not stop the host. `dispose()` cancels timers/socket/reconnect and rejects all pending requests; no callbacks run after disposal.

## Process entry

`packages/daemon/src/runtime/main.ts` is a small executable entry (built to `dist/runtime/main.js`) that reads `OPHINION_DATA_DIR`, `OPHINION_DAEMON_HOST`, `OPHINION_DAEMON_PORT`, `OPHINION_DAEMON_TOKEN` (optional), and `OPHINION_DAEMON_ORIGINS` (optional comma list), loads or creates the token file, starts the runtime, logs the listening address without the token, and handles SIGINT/SIGTERM with graceful stop. It exits non-zero on startup failure and never prints secrets.

## Patterns and data structures

- **Adapter**: `WebSocketSyncHost` adapts the WebSocket framing/auth contract to the existing `SyncHost`; route adapters translate existing sync/settings handlers to the wire without changing their logic.
- **Registry/Strategy**: resource and transaction route registries choose handlers by message type; auth/origin checks are injectable strategies. No Singleton: the runtime instance owns all state and dependencies are passed explicitly.
- **Observer**: connection status listeners, subscription observers, and existing delivery owners; subscriber callbacks are isolated and cleanup is idempotent.
- **Error handling**: expected client/protocol failures are `SyncErrorEnvelope`s; programmer invariants (invalid options, duplicate routes) throw synchronously at construction; unexpected handler errors are reported and mapped to generic `internal`; all timers, sockets, observers and handlers are cleaned up on close.

## Verification

- Protocol tests: round-trip hello/welcome/ping/pong/unsubscribe/error, malformed/unknown variants rejected, structural bounds, zero-Zod descriptor import.
- Daemon unit/integration tests: authenticated and rejected handshake (missing/wrong token, origin, version, timeout), malformed/oversized frames, route registration conflicts, snapshot/delta/live subscription over real loopback WebSocket, transaction accept/reject/idempotency, LLM settings request and projection changes, unsubscribe isolation, disconnect cleanup, plugin-host start/close, graceful repeated shutdown, and no-network empty startup.
- Client unit tests with a deterministic fake WebSocket/scheduler: handshake, request correlation, timeout, pending cap, error mapping, subscription snapshot/update/release/unknown frame, disconnect rejection, reconnect backoff cap, disposal, status listener isolation; an integration test against the real daemon runtime verifies reconnect catch-up via `SyncedStoreRegistry`.
- Edge cases explicitly exercised: empty slice, no cursor snapshot, cursor at head, gap/reconnect catch-up, oversized cursor reset, unsubscribe other connection id, duplicate transaction, malformed/unknown frame, connection close during in-flight read, shutdown with active clients, token file mode 0600 and insecure mode rejection.

## Risks and limits

- Token-file permissions are 0600 on POSIX; Windows ACL behavior is not audited in this change. Backups may contain the token and must be treated as sensitive.
- The runtime is single-user local; exposing the listener on a non-loopback interface is the operator's responsibility and still requires the token and origin policy. No TLS termination is included.
- Sync/settings handlers can perform disk or provider I/O; shutdown waits for handlers only up to a bound and relies on their own cleanup for provider processes. Unfinished operations may be interrupted on forced shutdown.
- Full LLM gateway composition wiring will be validated against existing gateway options; if any existing option requires an embedder-supplied dependency (for example a custom fetch or scheduler), the runtime passes the documented default and records it in tests.
- Plugin management over the wire and app UI connection/slices remain out of scope and will use the resource/transaction registries added here.
