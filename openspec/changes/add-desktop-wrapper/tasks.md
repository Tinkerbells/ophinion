# Tasks

## 1. Daemon local endpoint, instance record and shutdown control

- [x] 1.1 Extend the runtime protocol with authenticated `runtime.shutdown` request and response messages, validation, and `RUNTIME_PROTOCOL_VERSION` 2; verify with protocol runtime descriptor/schema tests and daemon handshake/validation tests.
- [x] 1.2 Add a local IPC listener mode to `RuntimeServer` (Unix domain socket on POSIX, named pipe on Windows, owner-only permissions, short-path fallback under the system temp directory) while keeping loopback TCP behavior and origin policy unchanged; verify with temporary-socket integration tests for authenticated requests, unauthorized rejection and existing TCP tests.
- [x] 1.3 Add `instance.lock` exclusive creation, atomic `instance.json` publication (`pid`, `startedAt`, endpoint, protocol/server versions, `desktopManaged`, no token), stale record replacement, second-daemon refusal, clean removal on shutdown, and `OPHINION_DAEMON_ENDPOINT` / `OPHINION_DAEMON_DESKTOP_MANAGED` process configuration; verify with process-entry tests for fresh publish, clean stop, stale replacement, live second-start refusal and token absence.
- [x] 1.4 Route authenticated `runtime.shutdown` to acknowledge and trigger the existing graceful shutdown path while rejecting unauthorized or pre-handshake requests; verify with real runtime integration tests over the IPC socket and a process test asserting exit code 0 and record removal.
- [x] 1.5 Document the local endpoint, instance record, single-instance contract and protocol version change in `docs/system-design.md`; verify the documented behavior matches the tests above and Prettier check passes.

## 2. Client transport bridge

- [x] 2.1 Add an explicit desktop bridge channel option to `WebSocketSyncHost` so the same host runs over a bridge-provided `WebSocketLike` without a browser URL or HTTP origin, preserving handshake, request correlation, timeouts, pending cap, subscriptions, reconnect and disposal; verify with fake-bridge unit tests for success, request-before-ready, close rejection, reconnect and disposal.
- [x] 2.2 Implement the renderer bridge adapter over the preload namespace and expose connection creation/disposal to the app; verify with tests mapping bridge events to open/message/close/error and disposal closing the session.
- [x] 2.3 Add the app desktop bootstrap that opens the connection when the desktop bridge exists, reports safe status and unavailable reasons, and disposes on unmount; verify with app shell tests using a fake bridge and confirm the browser build keeps the unavailable source unchanged.

## 3. Desktop host package and window

- [x] 3.1 Create `apps/desktop` with pinned Electron and electron-builder dependencies, TypeScript config, esbuild bundling for main and bundled daemon, separate preload compilation, original icon assets, root `dev:desktop` and `build:desktop` scripts, Vitest discovery and typecheck wiring; verify install, typecheck, build artifacts and a test proving the emitted preload imports only `electron`.
- [x] 3.2 Implement the `ophinion://app` privileged scheme handler with SPA fallback, `/index.html` redirect, path traversal guard and restrictive CSP headers, plus development-server loading; verify with unit tests for file/fallback/traversal/CSP and a production export check that the client entry is served.
- [x] 3.3 Implement window creation with secure web preferences, show-when-ready, theme background, validated external-link opening (HTTP/HTTPS/mailto), main-frame and subframe navigation blocking, window-open denial, single-instance focus, persisted clamped window state, minimal menu and platform close/activate rules; verify with unit tests for URL policy and geometry plus main-module tests for second-instance and close decisions.
- [x] 3.4 Implement the preload `contextBridge` namespace and main IPC session registry over the local endpoint (allowlisted commands, argument/session/frame validation, per-window session scoping, cleanup on window destroy); verify with tests for validation rejection and real-socket forwarding through the main transport.
- [x] 3.5 Add `electron-builder.yml` packaging for Linux, macOS and Windows targets with the web export resource, bundled daemon, unpacked runner and original icons; verify a Linux directory artifact where Electron binaries are available and inspect production web/desktop artifacts for absence of StoryLite, preview/fixture entries, source maps and tokens; record macOS/Windows packaging as unverified where host toolchains are absent.

## 4. Managed daemon lifecycle

- [x] 4.1 Implement the bundled daemon launcher using the Electron-as-Node runner with desktop environment (data directory, IPC endpoint, desktop-managed marker, TCP disabled), bounded log capture and readiness wait matching child `pid` and `startedAt`, with failure termination and reaping; verify with unit tests for launch arguments and a real-process integration test that starts the built daemon and completes readiness.
- [x] 4.2 Implement discovery, attach, start and replacement decisions: attach to a compatible live daemon without ownership, report an incompatible non-managed daemon without stopping it, replace an incompatible desktop-managed daemon, start the bundled daemon when none is live, refuse stale-identity stops and track captured `{ pid, startedAt }`; verify with unit tests for every branch and an integration test using a real instance record.
- [x] 4.3 Implement the single-pass quit lifecycle: close bridge sessions, authenticated graceful shutdown of the owned daemon, bounded deadline, forced termination with exit wait, attached daemon preserved, signal routing to quit and idempotent repeated quit; verify with real-daemon integration tests for graceful stop, ignored-shutdown force fallback and attached-daemon preservation.
- [x] 4.4 Wire daemon and connection status to the app window (starting, running, stopped, errored plus owned/attached and safe reasons); verify tests that every transition is reported and error reasons contain no token, secret or stack trace.

## 5. Integration verification and documentation

- [x] 5.1 Add an end-to-end desktop integration test without a display: start the built daemon through the lifecycle module, connect the real client host through the main bridge transport over the IPC socket, complete the authenticated handshake and a request, then quit and assert the daemon exits and its instance record is removed; verify repeated passes.
- [x] 5.2 Launch the real Electron app on an available display (Linux xvfb or desktop session) against the built production export and confirm the app origin loads with a sandboxed renderer, single-instance focus and daemon lifecycle; record the command and result, and mark macOS/Windows runtime checks not verified where no host toolchain exists.
- [x] 5.3 Update `docs/design.md` Development and verification with desktop commands and packaging limits, add Apache-2.0 modification headers and `THIRD_PARTY_NOTICES.md` entries for adapted Paseo files, and verify `pnpm run ci` and `openspec validate --all` pass after the final edit.
