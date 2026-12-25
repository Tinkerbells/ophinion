# Design

## Context

See [proposal.md](proposal.md) for motivation. Current pieces:

- The desktop host already carries an authenticated transport over the local IPC endpoint: the
  main process forwards text frames (`apps/desktop/src/local-transport.ts`), the preload exposes
  the narrow `window.ophinionDesktop` bridge (`apps/desktop/src/desktop-ipc.ts`,
  `apps/desktop/src/preload.ts`), and the renderer adapter
  `createDesktopBridgeConnection` in `packages/client/src/transport/desktop-bridge.ts` maps it
  onto `WebSocketSyncHost` via the explicit `desktopBridge` channel option.
- `apps/app/src/shell/desktop-bootstrap.ts` (`DesktopBootstrap`) already resolves connection
  details and opens a `WebSocketSyncHost` over that bridge, but its host is used only to derive
  `ShellModel.desktopStatus`. No learning destination can reach it.
- `apps/app/src/practice/connection.ts` (`PracticeConnection`) owns an explicit session:
  `connect(endpoint, token)` validates a WebSocket URL, constructs a `WebSocketSyncHost` with a
  browser WebSocket, and creates `SyncedStoreRegistry`, `openLearningStores` and `LearningClient`.
  Practice, and the shared `LearningConnectionProvider` /
  `apps/app/src/learning/connection-panel.tsx` being introduced by
  `add-graph-editing-and-diagnostics`, assume that explicit form.
- The desktop window serves `ophinion://app` with `connect-src 'self'`
  (`apps/desktop/src/app-scheme.ts`) and the daemon launches with only the IPC endpoint, so a
  direct `ws://127.0.0.1:<port>` connection from the renderer is impossible by design.

## Goals / Non-Goals

**Goals**

- One desktop bridge connection per window feeds shell status and every learning destination.
- Learning destinations in desktop builds start from the bridge with no credential form and
  preserve the existing learning session, sync cursor and write semantics.
- Web and non-desktop native builds keep the explicit endpoint/token flow unchanged.

**Non-Goals**

- New learning destinations, daemon/protocol changes, remote or relay hosts, credential
  persistence, offline writes, or relaxing the application CSP.
- Moving the runtime token out of the renderer process; the existing accepted risk and secrecy
  rules stay as defined by `desktop-app` and `client-transport`.

## Decisions

- **The shell owns the desktop transport; learning sessions borrow it.** `DesktopBootstrap` keeps
  resolving the bridge connection and creating the single `WebSocketSyncHost` with the runtime
  token held in its private state, so the token never reaches learning models or screens. It
  exposes the shared host and a connection source through the shell context instead of only the
  status snapshot. In web/native builds the same context exposes "no desktop connection" and
  learning code falls back to its local `PracticeConnection` transport.
  Alternative: let `PracticeConnection` call `createDesktopBridgeConnection` itself. Rejected:
  each destination (and shell status) would open a second bridge session and repeat the
  handshake, violating the one-session-per-window requirement.

- **Split transport ownership from learning-session ownership in `PracticeConnection`.**
  Refactor `PracticeConnection` (or the shared connection provider if
  `add-graph-editing-and-diagnostics` lands first) into a learning session over an injected
  `SyncHost` plus a transport owner:
  - explicit web/native path: creates and disposes its own `WebSocketSyncHost` from
    endpoint/token as today;
  - desktop path: borrows the shell's host, never calls `dispose()` on it, and only attaches and
    tears down its own `SyncedStoreRegistry`, learning stores and `LearningClient`;
  - the session maps host and daemon states onto the existing `PracticeConnectionStatus`
    (`disconnected | connecting | ready | reconnecting | error`) and keeps the existing pending,
    refused and uncertain write classification and single-submission rule.

  Alternative: run a second sync stack on the bridge host per destination. Rejected: duplicate
  subscriptions and write coordination across destinations; the shared connection already owns
  one host and routes subscriptions and transactions by request id.

- **Desktop supplies the connection source automatically.** `DesktopBootstrap.start()` already
  runs from `ShellProvider` on mount and retries until the daemon is ready, whether owned or
  attached. In desktop mode the shared learning provider creates its learning session from the
  shell host without a user `connect()` call and opens without `ConnectionPanel`'s endpoint/token
  fields. When the bridge host reports connecting/reconnecting/closed, or the desktop daemon
  status is starting/stopped/errored, the screens show the existing status primitives and safe
  reason; recovery reuses the host's capped backoff and sync cursor catch-up. The desktop
  connection is window-scoped, so in desktop mode the explicit Disconnect action is not offered;
  retries come from the host and bootstrap. `ConnectionPanel` renders only the status/reason in
  desktop mode, keeping the same layout and accessibility behavior.
  Alternative: require the learner to click Connect after the daemon is ready. Rejected: the
  desktop host already owns daemon readiness and supplies verified credentials; requiring manual
  entry contradicts the no-credentials requirement.

- **No direct loopback transport and no CSP change.** Desktop learning traffic goes only through
  the existing preload commands and main-process socket session. The daemon launch keeps using
  only the IPC endpoint, `connect-src 'self'` stays intact, and no token is displayed, stored in
  renderer storage, logged or placed in a URL. A browser/web build keeps using the validated
  loopback or secure WebSocket endpoint and the masked token form.

- **UI states use existing design-system primitives.** No new screens or visual forks.
  Connection state and reasons use `StatusBadge` and `Alert`; unavailable/loading states use
  `LoadingState` and `EmptyState`; actions use `Button`; layout uses `Pane`, `Stack`, `Inline`
  and `Text` with semantic tokens (`surface0`, `surface1`, `foreground`, `foregroundMuted`,
  `accent`, `danger`) and the shared `LayoutProvider` density. Compact targets remain at least
  44 units, wide pointer controls keep their 28/32-unit sizing, and the desktop connection-source
  branch is a behavioral branch, not a `Platform.OS` visual fork.

- **Coordination with the in-flight shared connection change.** `add-graph-editing-and-diagnostics`
  extracts `apps/app/src/learning/connection-provider.tsx` and `connection-panel.tsx` for
  Practice, Graph and Placement. Implement the desktop branch in that shared provider and session
  abstraction rather than adding a parallel provider; if the refactor is not present yet, extract
  the same seam first and keep its tests. Graph and Placement then receive the desktop connection
  without per-screen changes.

## Risks / Trade-offs

- **Disposing a borrowed host from a learning screen closes the shell connection** → explicit
  ownership flag on the session with a regression test: disposing/replacing a learning
  destination leaves the shell host connected; only `DesktopBootstrap.dispose()` or window close
  releases the bridge session.
- **Duplicate connections under React StrictMode or hot reload** → `DesktopBootstrap.start()` is
  idempotent and owns one host; the learning provider attaches once per shell host and tests
  assert the daemon sees one authenticated session for mount/unmount cycles.
- **In-flight `add-graph-editing-and-diagnostics` conflicts** → implement on top of its shared
  provider/panel; keep the provider contract transport-agnostic and re-run its Practice
  regression tests.
- **Token exposure via models or shared stores** → token stays inside `DesktopBootstrap`; desktop
  learning sessions receive only the host; tests assert the token is absent from model state,
  markup, storage, logs and error text.
- **Daemon unavailable for a long time leaves screens waiting** → screens keep the existing
  bounded retry/backoff with a safe unavailable reason and never show raw errors or spin without
  an explanation.
- **Desktop runtime verification is host-bound** → verify bundle build, unit tests and Linux
  Electron smoke with the bundled daemon; record macOS/Windows behavior as unverified where no
  host is available.

## Migration Plan

None for data or protocol. Web/native sessions keep their current form and credentials are not
persisted. Desktop builds start using the bridge connection on next launch; rollback is reverting
the app-side transport wiring with no daemon or schema change.
