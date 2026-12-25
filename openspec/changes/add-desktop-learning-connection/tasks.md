# Tasks

## 1. Shared desktop connection source

- [ ] 1.1 Refactor `DesktopBootstrap` and the shell context so the shell owns one bridge-backed connection and exposes a connection source to the app while keeping the runtime token private; keep `start()` and disposal idempotent. Verify with unit tests for one host per window, daemon/transport status transitions, disposal, StrictMode remount and token absence from exposed state.
- [ ] 1.2 Thread the desktop connection source through `LearningConnectionProvider` (or the shared provider extracted by `add-graph-editing-and-diagnostics`) so Practice and future learning destinations borrow the shell connection instead of opening their own bridge session. Verify with fake-bridge provider tests that opening and switching destinations creates one authenticated session and no second handshake.
- [ ] 1.3 Make the learning connection transport-agnostic: keep the explicit web/native `connect(endpoint, token)` path, add the injected shared-host desktop path, and keep the learning stores, sync cursor and pending/refused/uncertain write semantics over the borrowed host. Verify unit tests cover shared host not disposed by learning disposal, status mapping, reconnect catch-up and pending writes across connection loss.

## 2. Desktop learning states and documentation

- [ ] 2.1 In desktop mode show the shared connection state without endpoint or token fields or an explicit Disconnect action, using `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`, `Button`, `Pane`, `Stack`, `Inline` and `Text` with semantic tokens; verify starting, reconnecting, unavailable and recovered states in unit/screen tests, including compact and wide layouts, pointer/touch sizing and keyboard focus.
- [ ] 2.2 Preserve the non-desktop explicit connection flow and masked `ConnectionPanel`; verify the existing Practice connection/model tests and a browser test without the desktop bridge that opening Practice does not auto-connect and invalid endpoint/token input remains correctable without exposing secrets.
- [ ] 2.3 Update `docs/design.md` with desktop bridge learning connection behavior, desktop-versus-web states and verification limits; verify Prettier formatting and app/desktop typecheck.

## 3. Integrated verification

- [ ] 3.1 Run the Linux Electron desktop smoke with the packaged web export and bundled daemon under `ophinion://app`: open Practice, load the plan, create a concept and submit an attempt through the bridge; confirm the CSP still has `connect-src 'self'`, no loopback TCP listener opens, the daemon sees one authenticated session per window and the token is absent from DOM, storage and logs. Record macOS/Windows runtime behavior as unverified where no host is available.
- [ ] 3.2 Run the targeted browser acceptance for the web export against the isolated loopback daemon to confirm the explicit Practice flow still passes with no external requests.
- [ ] 3.3 Run `openspec validate add-desktop-learning-connection --strict` and `pnpm run ci`; record the results and any pre-existing failures separately.

## Workflow follow-up

- Archive the change after project review and verification are complete.
