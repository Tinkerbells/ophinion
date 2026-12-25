# Proposal

## Why

The desktop host serves the bundled client from `ophinion://app` with `connect-src 'self'` and runs its daemon over a local Unix socket or named pipe, while Practice still asks for a loopback WebSocket URL and token. The desktop bridge exists, but only shell status uses it, so the provider-free learning loop is unusable in the packaged desktop build. [`docs/direction.md`](../../../docs/direction.md#client-and-synchronization) requires one thin client layer over daemon-owned state, and [`docs/direction.md`](../../../docs/direction.md#v1-scope) includes the desktop target in v1.

## What Changes

- Desktop builds obtain the learning daemon connection through the existing desktop host bridge instead of a learner-entered WebSocket endpoint and token.
- Shell status and learning destinations share one authenticated bridge connection per application window; opening or switching learning destinations does not open another connection or repeat the handshake.
- In desktop builds, learning destinations become available once the daemon is running, whether the host started it or attached to an existing compatible daemon; starting, unavailable, reconnecting and recovery states stay visible and safe.
- Desktop builds keep the restrictive application CSP and do not open a loopback TCP listener or require a direct loopback WebSocket from the renderer.
- Web and non-desktop native builds keep the explicit, session-only endpoint and token connection unchanged.
- Existing learning write semantics, token secrecy and daemon ownership rules remain unchanged.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `desktop-app`: desktop learning destinations connect through the host bridge without endpoint or token entry, share the window's authenticated connection, report daemon and transport states, and leave web/native explicit connection behavior unchanged.

## Impact

Affects the app shell bootstrap and desktop status wiring, the Practice connection and its provider, and the shared learning connection provider planned by `add-graph-editing-and-diagnostics`. Unit and browser tests plus `docs/design.md` are updated. No daemon, protocol, plugin contract, sync engine or journal behavior changes; no new dependency is required.

Out of scope: new learning destinations or graph/placement screens, changing the web/native connection flow, credential persistence, offline queuing, remote or relay daemons, desktop auto-update, and weakening the application CSP.
