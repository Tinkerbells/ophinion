# Proposal

## Why

[`docs/direction.md`](../../../docs/direction.md#ui-direction) promises a thin desktop wrapper around
the web build, and the [v1 scope](../../../docs/direction.md#v1-scope) lists thin cross-platform
clients as one product. Today there is no desktop application, the daemon must be started by hand,
and the app shell has no live daemon connection ([`workspace-source.ts`](../../../apps/app/src/shell/workspace-source.ts)
always reports unavailable). Following Paseo's Electron approach gives one installable app that
loads the bundled web client, owns or attaches to the local daemon, and connects the renderer to it
without exposing a loopback port.

## What Changes

- Add an Electron desktop host for Linux, macOS and Windows that serves the exported web client
  under a dedicated application origin, loads it in a sandboxed window, enforces a single instance,
  restores window state, opens external links in the system browser and blocks navigation away from
  the app.
- Manage the local daemon from the desktop host: attach to a compatible daemon already running for
  the data directory, otherwise start the bundled daemon as a managed child; track ownership by
  instance identity; stop only the daemon this app started; replace a lingering desktop-managed
  daemon when its version is incompatible.
- Add a local IPC endpoint (Unix socket / Windows named pipe) and an instance record per data
  directory to the daemon, enforce one live daemon per data directory, and allow an authenticated
  graceful shutdown request. Existing loopback TCP configuration stays supported.
- Bridge the renderer's client transport to the local endpoint through a narrow preload API. The
  runtime token stays in the desktop main process and reaches the trusted window only for the
  handshake; handshake, request correlation, subscriptions, reconnect and bounds keep their current
  contract.
- Make app quit close transport sessions and stop the owned daemon gracefully with a bounded
  fallback, then exit; attached daemons keep running.
- Package desktop artifacts for Linux, macOS and Windows from the same web export and daemon build,
  with no StoryLite or fixture code in the production bundle. Development runs the desktop host
  against the web development server.

Out of scope: automatic updates, release channels, code signing and notarization publishing,
multi-window, tray and global shortcuts, custom URL protocols or deep links, CLI installation,
remote/SSH/relay daemons, Paseo's in-app browser, terminal, editor targets, workspace manager and
plugin UI, and new product screens or learning-session wiring beyond the desktop connection seam.

## Capabilities

### New Capabilities

- `desktop-app`: desktop host window and application origin, single instance, navigation and
  external-link containment, managed local daemon lifecycle, renderer bridge connection, and quit
  shutdown.

### Modified Capabilities

- `daemon-runtime`: local IPC endpoint and per-data-directory instance record, one live daemon per
  data directory, and an authenticated graceful shutdown request.
- `client-transport`: transport adapter over the desktop bridge that preserves the sync host
  contract.

## Impact

Adds an `apps/desktop` workspace (Electron main, preload, packaging configuration) and extends the
daemon runtime server, process entry and protocol runtime control messages. Extends the client
transport with a desktop bridge adapter and the app shell entry to connect through it. Root
workspace, build, lint, typecheck and Vitest configuration include the desktop app. Adapted Paseo
source requires Apache-2.0 modification headers and a `THIRD_PARTY_NOTICES.md` entry. No change to
sync semantics, learning core, LLM gateway or plugin contract.
