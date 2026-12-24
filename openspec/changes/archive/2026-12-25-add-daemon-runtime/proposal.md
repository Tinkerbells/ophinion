# Proposal

## Why

Ophinion has the sync contract, daemon sync engine, client sync engine, plugin host, design system, workspace shell, and LLM gateway, but they are not connected into a running daemon or a real client connection. There is no daemon composition root, no WebSocket endpoint, no authenticated session boundary, no routing for sync transactions or LLM settings, and no client `SyncHost` over a real socket. The Expo app therefore still uses local placeholder sources and cannot observe daemon-owned state.

`docs/direction.md` requires one local daemon as the single writer and WebSocket transport with MobX clients subscribing to slices rather than polling (`docs/direction.md#client-and-synchronization`). `docs/system-design.md` defines the daemon core, WebSocket disconnect recovery, and the boundary that clients send intents while the daemon validates and records them (`docs/system-design.md` sections 3–5 and 7). This change creates that executable boundary so later learning-core slices and plugins can be added without inventing a second transport or composition convention.

## What Changes

- Add a zero-Zod runtime protocol contract and structural schemas for the local connection:
  - `runtime.hello` / `runtime.welcome` handshake with protocol version and client identity;
  - `runtime.ping` / `runtime.pong` liveness;
  - `runtime.unsubscribe` for releasing one live subscription;
  - `runtime.error` and use of the existing structured error envelope for authentication, malformed frames, limits, and unavailable routes.
- Add a daemon runtime composition root:
  - one shared monotonic `SyncSequencer` and one in-memory sync delivery source router;
  - plugin host lifecycle owned by the runtime;
  - LLM configuration, secret store, grant store, permission engine, workspace manager, task store, task queue, provider registry, built-in providers, tool runtime, MCP manager, web tools, gateway, settings router, and five LLM sync projections;
  - registries for additional sync resources and sync transactions so the learning core can plug in without editing transport code;
  - optional services exposed to plugins through the existing `PluginHost` service map;
  - startup without configured providers, plugins, or network and bounded cleanup on shutdown.
- Add a local WebSocket server:
  - loopback binding by default, configurable host/port, origin allowlist, first-message token authentication with a persisted 0600 token file or injected token, handshake timeout, frame-size limits, and WebSocket heartbeat with dead-connection cleanup;
  - request routing by message type to sync resources, registered sync transactions, LLM settings, and runtime control messages; response and live-frame delivery bound to the originating connection;
  - authentication before any state read or subscription, structured errors without internal details, per-connection cleanup that detaches subscriptions, and bounded graceful shutdown.
- Add a client WebSocket `SyncHost`:
  - connects and authenticates, correlates requests by `requestId`, times out bounded requests, maps structured errors to `SyncRpcError`, multiplexes request responses and live subscription frames, and rejects pending work on disconnect;
  - reconnects with capped exponential backoff and exposes connection status so a `SyncedStoreRegistry` can mark slices stale and restore subscriptions;
  - no durable offline queue; unconfirmed overlays do not survive restart.
- Add a daemon process entry point with environment configuration, token file creation, signal handling, and a minimal runtime status surface for tests and embedding.
- Add integration and edge-case tests over real loopback WebSocket connections: handshake/auth rejection, origin rejection, malformed/oversized frames, snapshot/delta/live subscription, transaction accept/reject/idempotency, LLM settings request, unsubscribe and connection-close cleanup, reconnect catch-up, plugin host shutdown, and clean daemon stop.

Out of scope:

- Learning-domain journal, concept graph, mastery, diagnostics, repetition queue, daily plan, and learning transactions; those are the next `add-learning-core` change and will register resources/transactions through this runtime.
- Plugin installation, consent, enable/disable, reload, and removal over the wire; this change starts and stops the existing plugin host and exposes its service seam, while plugin management transport/UI belongs to a separate change.
- Remote or multi-user access, TLS termination, relay, pairing, accounts, permissions beyond the single local user, and offline synchronization.
- Provider adapter behavior, MCP/web tool behavior, billing, and LLM task semantics beyond wiring the existing gateway and settings router.
- New product screens or full LLM settings UI; the runtime contract must be usable by the app and future screens.
