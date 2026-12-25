# Tasks

## 1. Shared desktop connection source

- [x] 1.1 Refactor `DesktopBootstrap` and the shell context so the shell owns one bridge-backed connection and exposes a connection source to the app while keeping the runtime token private; keep `start()` and disposal idempotent. Verify with unit tests for one host per window, daemon/transport status transitions, disposal, StrictMode remount and token absence from exposed state.
- [x] 1.2 Thread the desktop connection source through `LearningConnectionProvider` (or the shared provider extracted by `add-graph-editing-and-diagnostics`) so Practice and future learning destinations borrow the shell connection instead of opening their own bridge session. Verify with fake-bridge provider tests that opening and switching destinations creates one authenticated session and no second handshake.
- [x] 1.3 Make the learning connection transport-agnostic: keep the explicit web/native `connect(endpoint, token)` path, add the injected shared-host desktop path, and keep the learning stores, sync cursor and pending/refused/uncertain write semantics over the borrowed host. Verify unit tests cover shared host not disposed by learning disposal, status mapping, reconnect catch-up and pending writes across connection loss.

## 2. Desktop learning states and documentation

- [x] 2.1 In desktop mode show the shared connection state without endpoint or token fields or an explicit Disconnect action, using `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`, `Button`, `Pane`, `Stack`, `Inline` and `Text` with semantic tokens; verify starting, reconnecting, unavailable and recovered states in unit/screen tests, including compact and wide layouts, pointer/touch sizing and keyboard focus.
- [x] 2.2 Preserve the non-desktop explicit connection flow and masked `ConnectionPanel`; verify the existing Practice connection/model tests and a browser test without the desktop bridge that opening Practice does not auto-connect and invalid endpoint/token input remains correctable without exposing secrets.
- [x] 2.3 Update `docs/design.md` with desktop bridge learning connection behavior, desktop-versus-web states and verification limits; verify Prettier formatting and app/desktop typecheck.

## 3. Integrated verification

- [x] 3.1 Run the Linux Electron desktop smoke with the packaged web export and bundled daemon under `ophinion://app`: open Practice, load the plan, create a concept and submit an attempt through the bridge; confirm the CSP still has `connect-src 'self'`, no loopback TCP listener opens, the daemon sees one authenticated session per window and the token is absent from DOM, storage and logs. Record macOS/Windows runtime behavior as unverified where no host is available.
- [x] 3.2 Run the targeted browser acceptance for the web export against the isolated loopback daemon to confirm the explicit Practice flow still passes with no external requests.
- [x] 3.3 Run `openspec validate add-desktop-learning-connection --strict` and `pnpm run ci`; record the results and any pre-existing failures separately.

## Workflow follow-up

- Archive the change after project review and verification are complete.

## Verification

Manual Linux Electron smoke on 2026-12-25 (`DISPLAY=:0`, packaged web export and
`pnpm run build:desktop` bundled daemon, Electron 44.12.2 launched with
`OPHINION_DESKTOP_LOAD_BUNDLED=1` and temp `OPHINION_DATA_DIR`/`XDG_CONFIG_HOME`, renderer
inspected via CDP at `ophinion://app/`). No defects were found; no source changes were needed.

- Window/security: `ophinion://app/` had no `require`/`module` globals, a frozen
  `window.ophinionDesktop` with only `invoke`/`subscribe`, `desktop.status.get` =
  `running`/`owned`, daemon endpoint kind `unix`, and runtime token file mode 600. The app scheme
  response kept `connect-src 'self'` (no `ws:`/loopback exception) and `nosniff`.
- Network/session: `ss -ltnp` showed no listener for the Electron/daemon process tree other than
  the harness `--remote-debugging-port` (CDP); renderer and CDP network saw zero WebSockets and
  only `ophinion://app` requests. The daemon's authenticated Unix socket count stayed exactly 1
  after shell connect, Practice, Graph, Placement, Models and chat.
- Practice: opened Practice with automatic bridge connection, no endpoint/token fields and no
  Connect/Disconnect; created concept "Desktop bridge smoke concept" with reference; confirmed
  plan row; submitted a "Correct" recall attempt and saw "Progress saved"; journal recorded 1
  `concept.upserted` and 1 `attempt.recorded`.
- Chat/Models over the same bridge: configured the real `omp` provider, discovered 36 models,
  granted chat through the missing-access flow and sent `Reply with exactly: pong`; transcript
  showed `You: Reply with exactly: pong` then `Assistant: pong`.
- Token secrecy: runtime token absent from DOM HTML/text, localStorage/sessionStorage/cookies/
  Cache Storage/IndexedDB names/window.name, renderer/CDP request and WebSocket URLs, renderer and
  CDP console output, `daemon.log`, `runtime/daemon.log`, Electron stdout/stderr,
  `runtime/instance.json` and `llm/config.json`; zero uncaught page errors. Electron exited 0 on
  SIGTERM and cleanup left no Electron/daemon processes or runtime instance/socket files.
- Unverified on this host: macOS and Windows runtime behavior; native keyboard/touch/screen-reader
  evidence.

Final checks on 2026-12-25: `openspec validate add-desktop-learning-connection --strict` passed;
`pnpm run ci` passed (Prettier, ESLint, typecheck, build, 152 test files / 1556 tests, OpenSpec 18
passed). No pre-existing failures.
