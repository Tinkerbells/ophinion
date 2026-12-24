# Proposal

## Why

The current UI change deliberately stops at shared controls and a reading-preferences reference
screen; it has no application frame, navigation, session workspace or model selector. Ophinion
will be used as an AI workspace for learning, where users already expect the familiar shape:
a collapsible left sidebar, a central conversation surface with the composer at the bottom, and
model selection attached to the session. The direction amendment in `docs/direction.md` records
this shell as part of the core UI.

## What Changes

- Add a responsive application shell with a leading sidebar, a flexible central workspace and an
  optional trailing context pane. Wide viewports dock the regions; compact viewports show one
  active pane and present the sidebar and context pane as overlays.
- Add the sidebar: new session, search, session list with active and busy state, navigation
  destinations, empty and error states, and a compact-mode overlay that closes after navigation.
- Add a session workspace: top bar with title and actions, scrollable transcript, bottom composer,
  empty/new-session state, scroll following, draft preservation per session and send/stop states.
- Add model and reasoning selection in the session composer/top bar. It lists configured models,
  displays the active model and reasoning level, changes them for the active session only and
  explains unavailable or unconfigured states.
- Establish the shell slot contract so built-in screens and future plugin panels use the same
  regions and navigation entries. No client plugin loading is included.
- Keep the shell accessible and consistent with the design system: semantic controls, visible
  focus, named regions, safe public reasons, keyboard shortcuts, touch targets and safe areas.

### Out of scope

- Chat persistence, message streaming, tool calling, provider or harness execution, budgets and
  routing logic; those belong to the LLM gateway and chat plugin changes.
- Conversation plugins or a client plugin loader; the shell defines slots only.
- LearnHarness code copying: it is AGPL-3.0 and is used strictly as a read-only behaviour reference.
- Paseo product shell features that do not serve the learning loop: workspaces, projects, agents,
  worktrees, tabs, terminal, relay, accounts and Paseo branding.

## Capabilities

### New Capabilities

- `workspace-shell`: responsive application frame, sidebar navigation and history, session
  workspace, composer, per-session model selection, shell slots and accessibility.

### Modified Capabilities

None.

## Impact

- `packages/ui`: shell layout model, sidebar and workspace regions, session list, composer,
  model selector, top bar and overlay/drawer presentation use existing tokens and primitives.
- `apps/app`: Expo Router routes mount the shell and provide an app-local shell view model; the
  reading preferences screen becomes a destination inside the shell.
- `docs/direction.md`: UI direction and v1 scope now include the application shell.
- Paseo Apache-2.0 shell-layout primitives may be adapted with the existing modification notice and
  `THIRD_PARTY_NOTICES.md`; no new runtime dependency is required.
