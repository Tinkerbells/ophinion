# desktop-app Specification

## Purpose

Desktop host that presents the bundled Ophinion web client as a native application on Linux, macOS and Windows and connects it to the local daemon.

## Requirements

### Requirement: Bundled client loads under an application origin

The desktop host SHALL serve the bundled web client from a dedicated application origin rather than a file URL, support client-side route fallback, and keep that origin stable across launches. Requests MUST NOT resolve files outside the bundled assets.

#### Scenario: Bundled client launches

- **WHEN** the desktop application starts with the packaged web assets
- **THEN** the window loads the client shell from the application origin and makes no external network request for its own assets

#### Scenario: Client route reload

- **WHEN** the window reloads or opens a client-side route such as the reading screen
- **THEN** the application origin returns the client entry for that route and the client renders the same route

#### Scenario: Path outside bundled assets

- **WHEN** the window requests a path that resolves outside the bundled web assets
- **THEN** the application origin responds with not found and never returns a file from elsewhere on disk

### Requirement: Production bundle excludes development fixtures

The packaged desktop application SHALL contain only the production web export and the daemon, excluding storybook, preview and browser-test fixtures, source maps and test files. A development launch MAY load the web development server instead of the bundled export.

#### Scenario: Production package inspection

- **WHEN** a packaged desktop build is inspected
- **THEN** it contains the production web client and daemon and contains no StoryLite, preview or fixture entry points

#### Scenario: Development launch

- **WHEN** the desktop host runs in development mode
- **THEN** the window may load the web development server while the production packaging path is unchanged

### Requirement: Sandboxed window and navigation containment

The desktop host SHALL load its window with context isolation enabled, Node integration disabled and renderer sandboxing. Main-frame navigation away from the application origin MUST be blocked. External HTTP and HTTPS links SHALL open in the system browser, unsupported URL schemes MUST be refused, and new windows MUST NOT open inside the application.

#### Scenario: External link opens in system browser

- **WHEN** the learner follows an external HTTP or HTTPS link in the client
- **THEN** the desktop host opens the link in the system browser and the application window stays on the current route

#### Scenario: Navigation away from the app is blocked

- **WHEN** a main-frame navigation targets an origin other than the application origin
- **THEN** the desktop host prevents the navigation and keeps the current client state

#### Scenario: Unsupported scheme refused

- **WHEN** a link or window-open request uses a scheme other than HTTP or HTTPS that is not an explicit user action
- **THEN** the desktop host refuses it without launching an external handler

#### Scenario: Renderer has no Node access

- **WHEN** the client renderer attempts to access Node.js or Electron APIs directly
- **THEN** those APIs are unavailable and only the documented desktop bridge is exposed

### Requirement: Single instance and window lifecycle

The desktop host SHALL allow only one running instance per user. A second launch SHALL focus the existing window instead of opening another. The first window SHALL restore its saved size and position clamped to available displays. Closing the last window SHALL exit the application on Linux and Windows and leave it active on macOS, where activation opens a window again.

#### Scenario: Second launch focuses the existing window

- **WHEN** the application is launched while an instance is already running
- **THEN** the existing window is shown and focused and no second window or daemon is created

#### Scenario: Saved geometry restored

- **WHEN** the application starts after a previous session whose saved bounds fit an available display
- **THEN** the first window opens with the saved size and position; bounds that no longer fit any display are clamped into the visible work area

#### Scenario: Last window closed

- **WHEN** the last window closes on Linux or Windows
- **THEN** the application quits and follows its daemon shutdown order; on macOS the application stays active and activation opens a window

### Requirement: Local daemon attach or start

On startup the desktop host SHALL discover the local daemon instance for its data directory. If a compatible daemon is running, the host SHALL attach to it without taking ownership. If none runs, the host SHALL start the bundled daemon as a managed child and wait for readiness within a bounded time. A running daemon with an incompatible protocol version MUST NOT be attached.

#### Scenario: Attach to a running compatible daemon

- **WHEN** a compatible local daemon is already running for the data directory
- **THEN** the desktop host connects to that daemon, reports it as attached, and does not start another daemon

#### Scenario: Start a daemon when none runs

- **WHEN** no local daemon runs for the data directory
- **THEN** the desktop host launches the bundled daemon as a managed child, waits until it accepts connections, and reports it as owned

#### Scenario: Incompatible daemon version

- **WHEN** a running local daemon uses a protocol version this desktop host does not support
- **THEN** the desktop host does not attach to it, reports an incompatible state, and does not stop it unless it is marked as managed by the desktop host

#### Scenario: Daemon readiness fails

- **WHEN** the launched daemon exits or does not become ready within the bounded startup time
- **THEN** the desktop host reports an error state, cleans up the failed child process, and leaves the window usable

### Requirement: Managed daemon stop safety

The desktop host SHALL stop a daemon only when its instance identity matches a daemon it started in the current session, or when it replaces a lingering desktop-managed daemon for a version mismatch. A daemon started outside the desktop host MUST remain attach-only and MUST NOT be stopped, restarted or replaced by the host.

#### Scenario: External daemon survives quit

- **WHEN** the desktop host attached to a daemon started outside the application and the learner quits
- **THEN** the daemon keeps running and its instance record remains

#### Scenario: Owned daemon stops on quit

- **WHEN** the desktop host started the daemon and the learner quits
- **THEN** the desktop host stops that daemon before exiting

#### Scenario: Changed instance identity is not stopped

- **WHEN** a stop is requested but the instance record now names a different process id or start time than the daemon the host started
- **THEN** the desktop host refuses to stop it and reports that the daemon changed

#### Scenario: Stale desktop-managed daemon replaced

- **WHEN** a daemon marked as desktop-managed from an earlier desktop session runs with an incompatible version
- **THEN** the desktop host stops it and starts its bundled daemon

### Requirement: Renderer connects through host bridge

The desktop host SHALL expose a narrow bridge to its trusted application window that carries the client connection to the local daemon endpoint. The runtime token MUST NOT appear in URLs, renderer storage, window arguments, logs or any other window. The bridge connection SHALL complete the standard authenticated handshake and preserve request, subscription, timeout, bound and reconnect behavior. Closing the window or quitting SHALL close its bridge sessions.

#### Scenario: Client connects to the managed daemon

- **WHEN** the bundled client opens its daemon connection through the desktop bridge
- **THEN** the daemon completes the standard authenticated handshake and serves requests and subscriptions over that connection

#### Scenario: Token is not exposed

- **WHEN** the renderer storage, page markup, URL and application logs are inspected after connecting
- **THEN** the runtime token is absent from all of them

#### Scenario: Daemon becomes unavailable

- **WHEN** the daemon connection closes or the daemon is restarted
- **THEN** the client reports a safe unavailable state, retries with the transport's bounded backoff, and reconnects when the daemon is ready again

#### Scenario: Window close releases sessions

- **WHEN** the application window closes
- **THEN** all bridge sessions for that window are closed and the daemon observes the disconnect and releases its subscriptions

### Requirement: Quit shutdown order

On quit the desktop host SHALL close its transport sessions, ask the owned daemon to shut down gracefully with a bounded deadline, force-terminate the owned daemon if it does not exit in time, and then exit. Quit MUST NOT leave a live owned daemon, bridge session or timer behind.

#### Scenario: Graceful owned daemon shutdown

- **WHEN** the learner quits while the desktop host owns a running daemon
- **THEN** the daemon stops gracefully within the deadline, its instance record is removed and the application exits

#### Scenario: Forced fallback

- **WHEN** the owned daemon ignores the graceful shutdown request beyond the deadline
- **THEN** the desktop host terminates the child process, waits for it to exit, and then exits

#### Scenario: Quit with attached daemon

- **WHEN** the learner quits while attached to a daemon started outside the desktop host
- **THEN** transport sessions close, the application exits, and the attached daemon remains running

### Requirement: Safe desktop status reporting

The desktop host SHALL expose connection and daemon status to its application window as one of starting, running, stopped or errored, together with whether the daemon is owned or attached. Error reasons MUST be safe messages that contain no token, secret or raw stack trace.

#### Scenario: Status transitions

- **WHEN** the desktop host starts, connects to a daemon, loses the daemon and recovers
- **THEN** the reported status follows starting, running, errored or stopped, and running again

#### Scenario: Error reason is safe

- **WHEN** daemon startup or connection fails
- **THEN** the reported reason explains the failure without exposing the runtime token, secrets or an internal stack trace

### Requirement: Desktop learning connection source

In a desktop build, learning destinations SHALL obtain their daemon connection through the desktop host bridge and MUST NOT require the learner to enter a WebSocket endpoint or runtime token. The desktop renderer MUST NOT require a direct loopback WebSocket connection, and the restrictive application content security policy SHALL remain unchanged.

#### Scenario: Desktop learning destination connects

- **WHEN** the desktop application is open with a compatible local daemon ready and the learner opens Practice
- **THEN** Practice loads the confirmed graph and plan over the host bridge without showing an endpoint or token form and without opening a direct loopback WebSocket connection

#### Scenario: Existing web and native behavior

- **WHEN** a client without the desktop host bridge opens a learning destination
- **THEN** the explicit session-only endpoint and token connection remains available and the client does not auto-connect

### Requirement: Shared bridge connection per window

The desktop host bridge SHALL provide one authenticated daemon connection per application window for shell status and learning destinations. Opening, switching or reopening learning destinations MUST NOT open an additional daemon session or repeat the handshake, and closing the window SHALL release the shared session.

#### Scenario: Switching learning destinations

- **WHEN** the desktop window has an authenticated bridge connection and the learner opens Practice and then switches to another learning destination
- **THEN** the daemon observes one authenticated session for that window and no second handshake occurs

#### Scenario: Window close releases connection

- **WHEN** the learner closes the desktop window
- **THEN** the shared bridge session closes and the daemon releases its subscriptions

### Requirement: Desktop learning connection states

Desktop learning destinations SHALL reflect daemon and bridge transport state before data is available. While the daemon is starting, unavailable or reconnecting, they SHALL show a safe state without credential fields; after recovery they SHALL restore subscriptions from the sync position, and a write awaiting confirmation MUST NOT be resubmitted automatically.

#### Scenario: Daemon starts after the window

- **WHEN** the desktop window opens while its local daemon is still starting and the daemon becomes ready shortly after
- **THEN** the learning destination shows a starting or unavailable state and then loads the confirmed plan without learner credential entry

#### Scenario: Connection loss and recovery

- **WHEN** the daemon connection closes during a learning session and the host reconnects
- **THEN** the destination reports a safe reconnecting or unavailable state, restores active subscriptions without reopening the window, and refreshes confirmed data

#### Scenario: Pending write during connection loss

- **WHEN** the connection closes while a learning write awaits confirmation
- **THEN** the destination reports the uncertain outcome and does not submit the write again automatically after reconnecting
