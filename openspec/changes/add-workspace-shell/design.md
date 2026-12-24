# Design

## Context

`add-ui-design-system` provides the tokens, themes, environment providers, controls, overlays and
the reading-preferences reference screen. It deliberately has no application frame, router shell
or chat surface. `packages/client` has MobX sync models and a transport seam, but no real
WebSocket host; `packages/daemon` has no chat or conversation service yet. The existing Expo root
mounts `LayoutProvider`, `ReadingProvider` and the reading screen directly.

See [proposal](proposal.md) for motivation and [spec](specs/workspace-shell/spec.md) for the
behaviour contract. The shell is a core UI layer; chat data, model catalogs and provider calls are
outside this UI change.

## Goals / Non-Goals

**Goals:** a familiar AI-workspace frame that works inside the current Expo app, uses only public
design-system primitives and tokens, keeps one shell model in MobX, and is verifiable on web and
native exports before real chat and gateway data are connected.

**Non-Goals:** a chat protocol, message streaming, tool calls, provider credentials or gateway
routing; plugin client loading; a port of Paseo's workspaces, projects, tabs, agents or terminal;
a markdown/code-rendering engine; file attachments; desktop packaging.

## Decisions

### Shell geometry belongs in `packages/ui`

Add `shellMetrics` to `packages/ui/src/tokens`: sidebar width 288, context width 320, top-bar height
56, minimum center width 480 and the existing 600 compact breakpoint. The values are layout
constants, not palette values, and stay out of screens. The shell lives under
`packages/ui/src/components/ui/shell` so it is part of the public UI primitives layer and the
existing ESLint boundary continues to allow raw native controls only there.

Compute geometry from `useLayout()` rather than reading the viewport or platform in a screen:

- compact (below 600): one active workspace pane; sidebar and context pane are overlays;
- wide: sidebar docks when open at 288 units; the context pane docks at 320 only when the remaining
  center width is at least 480, otherwise it overlays;
- wide touch tablets keep touch targets and the docked layout; compact is determined by available
  width, not pointer type.

Use a pure layout function with inputs (`width`, sidebar open, context requested, active overlay)
and outputs (region placement, widths, center width). Keep region slots mounted while switching
between docked, overlay and hidden presentation so drafts, scroll position and focus survive a
breakpoint crossing. The overlay presentation uses the existing overlay owner and focus
restoration contract; add a navigation-drawer variant beside `AdaptiveModalSheet` in the shell
layer rather than sending the sidebar through a centered dialog.

### Sidebar and destinations

`ShellSidebar` composes `Button` (new session), `SearchField` (session search), `PressRow` (session
rows and navigation entries) and `StatusBadge` for busy state. The list is a flat recent-session
list. Search filters titles locally and shows a no-match state; loading and load failures use
`LoadingState` and `Alert` with a retry action. Active and busy states are also part of accessible
names; busy state uses the badge label and icon, not only a color.

Destinations are registered through a public shell contract: `{ id, label, order, icon?, href?,
screen, context? }`. The app supplies an Expo Router adapter; the shell itself has no router
dependency. The contract drives sidebar entries, the active destination, context-pane requests and
removal. Removing a selected contribution selects the previous valid destination or the first
registered one. Built-in screens use this contract; plugin loading is not part of this change.

### Session workspace and composer

`SessionWorkspace` owns a top bar (sidebar toggle, title, screen actions), a scrollable transcript
and a bottom composer. The transcript is a list of role-labelled message rows with body text at the
reading measure; no bubble-per-message cards and no markdown renderer. Empty sessions show named
guidance and focus the composer. New messages follow the bottom only while the user is already at
the bottom; scrolling up stops following until the user returns.

`Composer` wraps a multiline field with send and stop actions. Drafts are stored per session in a
MobX map, so switching sessions or resizing never loses text. Send is blocked while empty, while
busy or when no usable model is selected. Stop cancels the active response without clearing the
next draft. Attachments and additional composer actions are shell slots for a later change.

### Model and reasoning selection

`ModelSelector` shows two controls near the composer: the active model and optional reasoning
level. It receives a catalog through the app's model contract
(`ModelOption { id, label, providerLabel?, status, reasoningLevels?, unavailableReason? }`) and a
per-session selection `{ modelId?, reasoningLevel? }`. Selection writes only that session. The
catalog and selection persistence are app/daemon responsibilities; the UI never reads provider
configuration or secrets.

Use a shared anchored menu primitive for wide viewports and `AdaptiveModalSheet` for compact
viewports. The menu has listbox/radio semantics, arrow/Home/End navigation, Enter/Space selection,
Escape dismissal and focus restoration. Unconfigured or unavailable models show a named status and
safe reason, and sending is blocked with a route to configuration. The app-local model starts with
an empty catalog and honest unconfigured state until the gateway catalog is wired; tests inject
catalogs and sessions.

### State and app integration

Add an app-local `ShellModel` in `apps/app/src/shell` (MobX 7 with explicit annotations) that owns
sidebar open state, active destination, session list/drafts, model selections and the model
catalog. Data enters through one `WorkspaceSource` interface so the daemon/sync implementation can
replace the app-local source without changing shell components. Until that source exists, the app
shows empty/disconnected states and session-only drafts rather than fake history or fake
acknowledgements.

Expo Router becomes the destination adapter: the root layout mounts providers and the shell around
the active route; `/` is the session workspace, `/sessions/[sessionId]` selects a session,
`/settings/reading` keeps the existing reading preferences screen as a destination. The existing
reading screen's content and session-only behaviour stay unchanged. The shell owns the single app
top bar and page heading; destination screens compose their content inside the central workspace.

### Accessibility and keyboard

Use semantic roles and labels on navigation, workspace, context pane, list rows, composer and
model menus. Visible focus comes from the shared controls. Provide shortcuts for sidebar toggle,
search focus, new session and model selection on keyboard-capable targets; shortcuts must not fire
while a text field is composing, except the documented Escape/Enter handling inside menus. Compact
overlays trap focus and restore it to the opener. Use `useLayout()` insets once per physical root,
so safe areas and keyboard overlap are not consumed twice.

### Paseo and LearnHarness provenance

- **Paseo 0.22.4** (`24017c51a4a9371c662b3b7636b79ee22b87f4ef`, Apache-2.0): adapt the pure
  geometry and persistent-region ideas from `packages/app/src/shell-layout/{types,solver,
viewport-model,layout-mode,region-slot}.tsx`, plus the top-bar/overlay interaction lessons from
  `packages/app/src/components/headers` and `components/ui/floating-panel-portal.tsx`. Strip
  workspaces, projects, tabs, agent lists, relay, native window chrome and Unistyles-specific
  workarounds. Every adapted file keeps the Apache-2.0 modification header and is recorded in
  `THIRD_PARTY_NOTICES.md`.
- **LearnHarness** (`feda548aa3cbadb89b4176761473bfbdc5df3584`, AGPL-3.0, read-only): use only as
  a behaviour/layout reference for the sidebar, session rows, model pill and top-bar hierarchy.
  Do not copy code, comments, component structure or assets; AGPL-3.0 is incompatible with copying
  into this repository.

## Risks / Trade-offs

- **Docked sidebar consumes width on small wide screens** → dock only at 600+ and require 480
  units of center width before docking the context pane; otherwise overlay.
- **Shell components duplicate controls or escape the design system** → keep shell under
  `components/ui/shell`, compose public controls, and extend lint cases for any new slot path.
- **Model selection is mistaken for gateway configuration** → label selector as a per-session
  choice; show unconfigured/unavailable states honestly; keep provider secrets and routing out of
  the UI.
- **Ephemeral shell state is mistaken for saved history** → start with empty/disconnected states;
  keep drafts session-only and document the boundary; no fabricated messages or acknowledgements.
- **Persistent region mount can leave hidden panes in the tab order** → set visibility, pointer
  events and accessibility hidden state in one place; test focus on compact/wide crossings.
- **Native keyboard/drawer behaviour differs from web** → isolate platform behavior in
  `environment`/shell adapters; verify bundles and device-specific focus, back and keyboard
  handling separately.

## Migration Plan

Land the design-system change first. Add shell tokens/metrics and pure layout tests, then sidebar
and workspace primitives, then model selection and app integration. The reading screen becomes a
destination without changing its model or copy; the default route becomes the session workspace
with honest empty/unconfigured states. Roll back the app route and shell layer together; no
protocol, daemon or stored-data migration is required.

## Open Questions

None that change the spec or task order. The exact chat/LLM integration and client plugin loading
are deferred to their own changes; the shell exposes the seams they need.
