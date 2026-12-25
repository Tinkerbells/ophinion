# Design

## Context

See [proposal.md](proposal.md) for motivation and the spec deltas for required behavior.

Current constraints that shape the approach:

- `apps/app` is an Expo + React Native Web client. `pnpm --filter @ophinion/app run export:web`
  writes a static SPA export to `apps/app/dist`. The shell resolves its workspace data through
  `WorkspaceSource`; the only implementation today is `UnavailableWorkspaceSource`
  (`apps/app/src/shell/workspace-source.ts`), so no live daemon connection exists.
- `packages/daemon` exposes `RuntimeServer` over loopback TCP (`node:http` + `ws` noServer) with
  token authentication, origin allowlist, bounded frames and graceful shutdown. The process entry
  (`packages/daemon/src/runtime/main.ts`) reads `OPHINION_DATA_DIR`, `OPHINION_DAEMON_HOST`,
  `OPHINION_DAEMON_PORT`, `OPHINION_DAEMON_TOKEN` and `OPHINION_DAEMON_ORIGINS`, and creates a
  0600 token at `<dataDir>/runtime/token`. There is no instance record, socket listener, data
  directory lock, or shutdown control message.
- `packages/client` provides `WebSocketSyncHost` over a `WebSocketLike` interface with an
  injectable `webSocketFactory`, reconnect backoff, request correlation and subscription routing.
- The workspace is a pnpm workspace (`apps/*`, `packages/*`), strict TypeScript with explicit
  `tsc -b` build lists, Node Vitest over `packages/*/src`, `apps/app/src` and `tooling`, and CI
  runs format, lint, typecheck, tests and OpenSpec validation.
- Reference: Paseo 0.22.4 at commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef`
  (`/tmp/paseo-ref`, Apache-2.0). Its desktop package wraps the same Expo web build in Electron and
  manages a bundled daemon. We follow its architecture where it fits this repository's protocol
  and drop the subsystems that are out of v1.

## Goals / Non-Goals

**Goals**

- One installable desktop app that opens the existing web client and reaches a local daemon
  without a loopback TCP port or a browser tab.
- Daemon lifecycle that is safe with mixed starts: desktop-launched, CLI-launched, stale records,
  version mismatch and crash recovery.
- A narrow, testable seam between Electron main, preload and renderer so the transport contract is
  shared with the existing client host rather than rebuilt.
- Packaging that carries only the production web export and daemon.

**Non-Goals**

- Auto-update, release feeds, code signing/notarization pipelines.
- Multi-window, tray, global shortcuts, custom URL protocol/deep links, CLI installation.
- Remote/SSH/relay daemons, Paseo's in-app browser, terminal, editor targets, workspace manager,
  plugin UI, attachment bridge or settings screens.
- New product screens or learning-session data mapping in the client shell.

## Decisions

### Electron package and build layout

Add `apps/desktop` as an Electron workspace package. Electron and electron-builder are pinned to
exact versions (start from Paseo's tested `electron@44.12.2` and `electron-builder@26.18.0`; adjust
only if they fail on this repository's Node line). TypeScript compiles the package with its own
`tsconfig.json` (`apps/desktop` is excluded from the NodeNext package build list and checked with
`typecheck` like `apps/app`).

- **Main and daemon**: bundled with esbuild into `dist/main.cjs` and `dist/daemon/main.mjs` with
  `electron` external for main. Bundling avoids shipping pnpm workspace symlinks and production
  dependency trees inside the asar and keeps `ws` as plain JavaScript.
- **Preload**: compiled separately with `tsc` to a single file and MUST import only `electron`
  (type-only imports are erased). A unit test inspects the emitted preload and fails on any local
  or third-party runtime import; Paseo's preload sandbox rule is the reason (a local `require`
  aborts the sandboxed preload before `contextBridge` runs).
- **Pure modules**: application protocol handler, instance record parsing/validation, daemon
  launcher arguments, window-state geometry, IPC session registry, and transport adapter logic are
  plain functions with injected dependencies. They live in `apps/desktop/src` and are covered by
  Vitest; add `apps/desktop/src/**/*.test.ts` to `vitest.config.mts`.

Alternatives: putting desktop code in `packages/` breaks the repo's apps-vs-libraries boundary;
shipping unbundled workspace packages makes asar packing of pnpm symlinks fragile and needlessly
large.

### Application origin and window security

Serve the bundled web export from a privileged custom scheme `ophinion://app` registered before
`app.whenReady()` with `standard`, `secure`, `supportFetchAPI` and `codeCache` privileges. The
handler serves files from the packaged `app-dist` directory through `net.fetch(fileURL)`, applies
SPA fallback (`index.html`) for extensionless routes, redirects `/index.html` to the route URL,
and rejects paths that resolve outside the bundle. A restrictive CSP is returned on app-scheme
responses: `default-src 'self'`, no remote script/style/frame sources, and connection sources
limited to what the production export actually needs (the daemon goes through the bridge, so
`connect-src` needs no daemon address). Start with Expo's required directives and relax only what
the built export proves necessary; never disable `webSecurity`.

Window creation follows Paseo's secure defaults: `contextIsolation: true`, `nodeIntegration: false`,
`sandbox: true`, no `<webview>` tag, preload only from the app bundle, `show: false` until ready,
background color from the current system appearance. Navigation policy opens HTTP(S) and mailto
links through the system browser after scheme validation, blocks main-frame navigation to any
other origin, blocks `file:`/app-scheme subframe navigation, and denies in-app window opens.
Development mode loads the Expo web development server on an explicit port outside the 8081 default
range (Paseo uses 8082–8089 because 8081 is often occupied); production always uses the app scheme.

Alternatives: `file://` has an opaque origin, breaks fetch and storage assumptions, and gives no
stable cache key; a bundled localhost HTTP server adds a port and lets other local pages reach the
client. The custom scheme is Paseo's proven choice.

Window state persists size, position and maximized state in `<userData>/window-state.json`
(atomic write) and is clamped to the current work areas on startup. A single window is restored;
multi-window is out of scope. `app.requestSingleInstanceLock()` runs before daemon startup;
`second-instance` restores and focuses the existing window instead of creating a window or daemon.
On macOS the app stays active with no window and `activate` recreates the window; Linux and Windows
quit when the last window closes.

### Local daemon endpoint and instance contract

Extend `RuntimeServer` and the daemon process entry with a local IPC endpoint:

- `OPHINION_DAEMON_ENDPOINT` selects a Unix domain socket (POSIX) or named pipe (Windows). When it
  is set the daemon listens for the same HTTP-upgrade WebSocket protocol on that endpoint; when TCP
  host/port are also configured, both listeners may run, but the desktop launch sets only the IPC
  endpoint so no TCP port opens.
- POSIX: socket lives under `<dataDir>/runtime/` (directory 0700), socket mode 0600. Default path
  `<dataDir>/runtime/daemon.sock`; if the resolved path exceeds the platform socket-path limit
  (~104 bytes on macOS), use a short owner-only directory under the system temp directory keyed by
  a hash of the canonical data directory and record the actual path in the instance record.
  Windows: named pipe `\\.\pipe\ophinion-<hash>` with a security descriptor restricted to the
  current user.
- The origin policy is unchanged: local connections sent by Electron main carry no `Origin`
  header and are allowed, and the runtime token handshake remains mandatory on every connection.

The runtime protocol gains authenticated `runtime.shutdown` request and
`runtime.shutdown.response` control messages; `RUNTIME_PROTOCOL_VERSION` moves to `2` because the
published message set changes and the existing compatibility rule requires an exact version match.
The daemon acknowledges, then runs its existing graceful shutdown path and exits. Unauthenticated
or pre-handshake shutdown requests are rejected without affecting the daemon. Desktop always ships
with its matching bundled daemon, so a version-1 CLI daemon is treated as incompatible.

Instance record `<dataDir>/runtime/instance.json` (mode 0600, atomic temp+fsync+rename) is written
after the listener accepts connections and contains: `pid`, `startedAt` (daemon start timestamp
string unique to the process), `endpoint: { kind: 'unix' | 'pipe', path }`, `protocolVersion`,
`serverVersion`, `desktopManaged`. It never contains the token. Clean shutdown removes it.

Single-instance serialization uses a lock file `<dataDir>/runtime/instance.lock` created with
exclusive-create semantics before stores open, containing `{ pid, startedAt }`. On startup a
lock whose pid is not alive is stale and replaced; a lock naming a live process fails startup with
a clear error naming the data directory. The instance record is removed before or with the lock on
shutdown. A crash leaves both; next start sees the stale pid and replaces them.

Alternatives: only loopback TCP (simpler, but reopens the origin/CORS question and exposes a port
to every local process); only signals for stop (POSIX-only graceful path, Windows would terminate
hard); reusing Paseo's CLI status probe (unneeded once the daemon writes a structured record).

### Bundled daemon launch

The packaged app carries the bundled daemon (`dist/daemon/main.mjs`) and a small unpacked Node
entrypoint runner (`app.asar.unpacked/.../node-entrypoint-runner.cjs`). Electron launches the
daemon by executing its own binary with `ELECTRON_RUN_AS_NODE=1` and the runner, which normalizes
`process.argv` and imports the daemon entry — Paseo's approach, avoiding a separate Node runtime.
In development the same path runs the built daemon from the workspace with `process.execPath`.

Launch environment: inherit `process.env`, set `OPHINION_DATA_DIR` to the resolved desktop data
directory (default `~/.ophinion`, matching the CLI, overridable from the environment), set
`OPHINION_DAEMON_ENDPOINT` to the per-data-directory endpoint, remove host/port overrides so no
TCP listener opens, and set `OPHINION_DAEMON_DESKTOP_MANAGED=1` so only this launch writes
`desktopManaged: true`. The daemon owns token creation and the desktop main reads the token file
with the existing restrictive reader only when it needs the handshake.

Readiness: the desktop waits up to 30 seconds for the instance record matching the child pid and
`startedAt`, then performs an authenticated connection check. Child stdout/stderr append to
`<dataDir>/daemon.log` through a bounded writer without tokens. Startup failure, early exit or
timeout reports the error state, terminates and reaps the child, and leaves the window usable.

Discovery and ownership:

1. Read the instance record for the data directory.
2. If a live daemon with a supported protocol version exists, attach without ownership; never
   stop it.
3. If a live daemon exists with an unsupported protocol version: do not attach. If it is marked
   `desktopManaged: true`, stop it (matching its captured `{ pid, startedAt }`) and start the
   bundled daemon; otherwise report an incompatible state and leave it running.
4. If none is live, start the bundled daemon as a managed child and remember `{ pid, startedAt }`.

Stop requests carry the captured `{ pid, startedAt }` and are refused if the current record names
a different instance. Only a daemon launched in this session or a replaced desktop-managed daemon
is ever stopped.

### Desktop bridge and client transport

Main keeps a per-window IPC session registry. The preload exposes one narrow namespace via
`contextBridge` with:

- `invoke` commands with a fixed allowlist: read daemon/connection status, obtain connection
  details (`{ endpoint, token }`), open/send/close a local transport session;
- event subscription for scoped `transport` events (`open`, `message`, `close`, `error` with a
  session id) and daemon status changes.

Main validates every argument (session id charset/length, text frame size matching the daemon's
frame bound, known command), rejects binary frames (the Ophinion runtime protocol is JSON text),
bounds session count per window, and scopes sessions to the sending `webContents`. Window
`destroyed` closes that window's sessions. The token is returned only to the trusted app window on
request, stays in renderer memory for the handshake, and is never placed in URLs, window arguments,
storage, logs or error text.

The main-process transport opens a `ws` WebSocket over `net.connect` to the Unix socket or named
pipe, forwards text frames to the renderer, and maps open/close/error frames to the session's
events. The renderer adapter implements the existing `WebSocketLike` interface on top of the
preload API. `WebSocketSyncHost` gains a desktop-bridge channel option that uses this adapter
instead of constructing a browser WebSocket; handshake, request ids, timeouts, pending cap,
subscription multiplexing, reconnect backoff and disposal stay in the one host implementation.
No synthetic URL is required: the bridge channel is explicit, matching the requirement that the
transport not require a browser WebSocket URL or HTTP origin. Alternatively, the factory seam
already used by tests could wrap the bridge, but an explicit option keeps the desktop connection
describable without parsing a fake URL.

App wiring: `apps/app` gains a small desktop bootstrap module (behind `window.ophinionDesktop`)
that opens the bridge connection when the desktop bridge is present, disposes it on unmount, and
exposes connection status and safe reasons through the shell runtime; the unavailable workspace
message stays accurate when the daemon is disconnected. No session, chat, model or sync-projection
mapping is added here.

### Quit and shutdown ordering

Quit is single-pass and idempotent. `before-quit` prevents default once, closes all bridge sessions
(main closes their sockets), and when the daemon is owned:

1. sends `runtime.shutdown` over a short-lived authenticated connection and waits for the child to
   exit;
2. if the child does not exit within the bounded deadline (10 seconds), terminates it
   (SIGKILL on POSIX, process termination on Windows), waits for exit and reaps it;
3. removes pending timers and calls `app.exit(0)`.

Attached daemons are skipped. SIGINT/SIGTERM/SIGHUP route to `app.quit()`. On macOS, closing the
window does not quit and the owned daemon keeps running until the app quits; a crash leaves the
owned daemon running and marked `desktopManaged: true`, which the next launch attaches to or
replaces if incompatible. Force termination can leave a torn journal tail; the existing journal
and ledger recovery rules already handle interrupted tails.

### Packaging and verification

`apps/desktop/electron-builder.yml` builds Linux (AppImage, deb), macOS (dmg, zip) and Windows
(nsis) targets from the same inputs: `dist/main.cjs`, `dist/preload.cjs`, the unpacked runner,
`apps/app/dist` copied as `extraResources/app-dist`, and the bundled daemon. Original Ophinion icon
assets are added under `apps/desktop/assets`; no Paseo brand assets are copied. Production
packaging is a separate command (Electron binaries and platform toolchains are not part of routine
CI); CI runs desktop typecheck, unit tests, bundled build and the existing web export check.

Verification layers:

- Unit tests for scheme handling and fallback, path traversal, window-state clamping, instance
  parsing, ownership/stop decisions, bridge argument validation and transport events, preload
  import hygiene.
- Integration tests with real `RuntimeServer` over a temporary Unix socket (or named pipe on
  Windows), real instance files and the real daemon process entry: readiness, single-instance lock,
  stale cleanup, authenticated shutdown request, external daemon preserved.
- Client transport tests with a fake bridge channel covering handshake, timeouts, close, reconnect
  and disposal; a real-socket bridge test in Node exercising main-side transport forwarding.
- Production bundle inspection: exported web bundle and desktop package contain no StoryLite,
  preview or fixture entry points and no embedded token.
- Real Electron launch is exercised where a display server exists (Linux CI/dev); macOS and Windows
  manual smoke and packaging remain host-specific and are reported as not verified when
  unavailable.

## Paseo adaptation and provenance

Use Paseo 0.22.4 at `24017c51a4a9371c662b3b7636b79ee22b87f4ef` read-only. Adapted patterns and
files:

- `packages/desktop/src/app-scheme.ts` → `ophinion://app` protocol handler and SPA fallback.
- `packages/desktop/src/main.ts` → window creation/security defaults, navigation guards,
  single-instance lock, app lifecycle, menu structure.
- `packages/desktop/src/preload.ts` → narrow `contextBridge` invoke/event pattern.
- `packages/desktop/src/daemon/{daemon-manager,local-transport,node-entrypoint-launcher,node-entrypoint-runner,quit-lifecycle}.ts`
  → managed daemon discovery/ownership, IPC transport session handling, Electron-as-Node runner
  and quit order.
- `packages/desktop/src/window/window-state.ts` → saved geometry clamped to work areas.
- `packages/app/src/desktop/daemon/desktop-daemon-transport.ts` → renderer bridge adapter pattern.
- `packages/desktop/electron-builder.yml` → packaging structure (platform targets, resources).

Not copied: in-app browser automation/proxy/webviews, editor targets, terminal, CLI installation,
relay and SSH hosts, auto-updater/release feeds, settings screens, Paseo branding, icons or copy.
Every adapted file carries the Apache-2.0 header with a modification notice; files are listed in
`THIRD_PARTY_NOTICES.md` under the pinned commit.

## Risks / Trade-offs

- **Electron size and memory footprint** (~150 MB) → accepted for a thin desktop wrapper; Tauri was
  rejected because the reference, daemon-as-Node bundling and Chromium consistency favor Electron.
- **Preload sandbox breakage from a local import** → separate tsc compile plus an emitted-preload
  import test, following Paseo's regression guard.
- **CSP versus Expo export** → start from the export's required directives, verify the actual
  bundled client under the protocol handler, and never disable `webSecurity`.
- **Token in renderer memory** → local content, strict CSP, blocked navigation and no Node access
  limit exposure; the local daemon token is local-admin trust anyway. A main-process handshake
  proxy would avoid renderer token access but changes the authenticated handshake contract; not
  needed now.
- **Unix socket path length** → short hash-keyed temp path recorded in the instance record.
- **Windows named-pipe permissions and graceful stop** → restrict the pipe ACL and still require
  token auth; graceful stop uses the authenticated shutdown request before forced termination.
- **Single-instance lock race and stale pid reuse** → exclusive-create lock, liveness check, and
  instance identity comparison `{ pid, startedAt }`; PID reuse is a residual low risk accepted
  without OS-specific start-time APIs.
- **Mixed old CLI daemon and new desktop daemon on one data directory** → the first daemon release
  with this change writes the lock; an older daemon does not. Document that desktop and daemon ship
  as one version and upgrade the CLI daemon before using the desktop app.
- **Cross-platform verification limits** → Linux host can verify build, unit/integration tests,
  Unix socket behavior and packaging config; macOS/Windows native smoke, signing and named-pipe
  ACL behavior are reported as not verified where the toolchain is unavailable.
- **No auto-update** → users reinstall desktop builds manually; updates remain a later change.

## Migration Plan

Additive at runtime: existing loopback TCP daemon launches, browser clients and CLI behavior stay
supported; the new wire message bumps `RUNTIME_PROTOCOL_VERSION` to `2`, so workspace client and
daemon rebuild together. No data schema or store migration is needed; `<dataDir>/runtime/` gains
`instance.lock` and `instance.json` beside the existing token. Rollback removes `apps/desktop` and
the new daemon options; the core stores and protocol remain usable by the previous version only if
the daemon is stopped and the data directory is unchanged (no schema touched). Deploy desktop and
daemon from the same release.
