# Reading and interface conventions

A learner should be able to judge a change against a real passage. Keep the reading sample prominent and group controls by what they change. Use short labels and explicit verbs. Say when a setting lasts only for this session. A pending action is not a recorded result.

## Shared UI

Import from `@ophinion/ui` rather than its implementation files. Screens compose `Screen`, `ListDetail`, `Stack`, `Inline`, `Section` and `Text`. Use one page heading, section labels for groups and a bounded measure for reading. Let text grow and actions wrap before truncating a label. Use space for grouping, a quiet divider between adjacent sections, and no card per field.

- Use `Button` for actions, `IconButton` with an accessible label for familiar shortcuts and `PressRow` for navigation. Keep one filled accent action per surface. Use outline for alternatives and quiet for cancellation. Show destructive intent only at confirmation.
- Label `Field` and `SearchField` even with a placeholder. Identify errors at their field. Use `SegmentedControl` for a short exclusive choice. Keep busy actions the same width, prevent repeat presses and dim disabled controls without changing hue.
- Use `Text` with `measure` for reading passages so body copy stays near 60 characters; titles and captions do not need it.
- Use `StatusBadge`, `Alert`, `LoadingState` and `EmptyState` for feedback. Include a text distinction and a safe next step. Do not copy exception messages into the interface.
- Use `AdaptiveModalSheet` for a focused task. Keep the draft outside the presentation. Only the top layer handles Back or Escape; return focus to the opener after dismissal.

`packages/ui/src/components/ui` owns raw native controls and the only raw platform imports for controls. `packages/ui/src/environment` owns viewport, pointer, safe-area and keyboard adapters. `packages/ui/src/theme` owns runtime appearance resolution and validation. `packages/ui/src/tokens` is the single source of palette, typography, spacing and corner values; the app Tailwind mapping imports it, so CSS never repeats palette literals.

## Appearance and geometry

`surface0` is the canvas; `surface1` is raised content. Use `foreground` for reading, `foregroundMuted` for supporting text and `accent` for the primary action and selection. Check text against its rendered background at 4.5:1 and essential markers at 3:1. Themes change in place, including overlays. Do not specify palette literals in screens.

Spacing steps are multiples of four logical units. `Stack` and `Inline` gap props accept a spacing step key from `@ophinion/ui/tokens` such as `4` for 16 units. `LayoutProvider` owns the 600-unit split, primary input and keyboard baseline across rotation. A narrow window or a touch-first tablet gets at least 44 by 44 targets. Wide pointer controls align at 32 or 28 units. These are minimum heights, not text clipping boxes. Safe areas and keyboard overlap belong to the screen/overlay root or `ShellFrame`, never more than one owner for the same content.

## Control hierarchy

- `Button`: accent for the single primary action, outline for an alternative, quiet for cancellation; `sm` for dense rows and `md` for primary actions.
- `IconButton`: square labeled shortcut; pass an icon node and always provide `label`.
- `PressRow`: navigation or selection row; shows a check mark and selected fill, and exposes `aria-current` to assistive technology.
- `Field` / `SearchField`: always visible label, optional multiline and larger text, inline error linked with `aria-describedby` and `aria-invalid`. `SearchField` includes a labeled clear action.
- `SegmentedControl`: named exclusive radio group with roving focus. On web, Arrow keys, Home, End, Enter and Space change or confirm the choice; selected state is exposed with `aria-checked`.
- `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`: text or accessible name always distinguishes the state; color is never the only cue. `SegmentedControl` exposes `aria-checked` on web and increment/decrement accessibility actions with focus feedback on native.

## Overlay ownership

`AdaptiveModalSheet` renders a bottom-aligned sheet below 600 units and a centered dialog at 600 or wider, with one title, scrollable body and reachable footer. Web uses native `<dialog>.showModal()` in a shared `#overlay-root` portal with `ThemeSurface` variables, inert background, Escape cancellation, focus cycling within the top dialog and opener or heading restoration. Native uses one full-window `Modal` per sheet with system Back and accessibility focus. Nested sheets are rendered as children of their parent; only the top sheet handles Escape and tab navigation.

## Application shell

`ShellFrame` composes three persistent regions: the leading `ShellSidebar`, the central workspace and the optional trailing context pane. `resolveShellLayout` in `@ophinion/ui` decides presentation from the available width: below 600 units one region is active at a time and sidebar/context appear as overlays; at 600 or wider the 288-unit sidebar docks when open, and the 320-unit context pane docks only when the remaining center stays at least 480 units wide. Regions stay mounted across docked, overlay and hidden states so drafts, search text, scroll position and focus survive resize and 599/600 crossings. The frame root consumes safe-area and keyboard insets once for the shell; region content does not add another inset.

`ShellSidebar` owns the new-session action, title search, recent-session rows and navigation destinations. Rows expose title, selected state and busy state with text (`Busy` badge), not color alone. `SessionWorkspace` owns the shared `ShellTopBar`, scrollable transcript and bottom `Composer`; `Composer` preserves one draft per session in the model and prevents duplicate send while busy, showing `Stop` instead. The transcript follows the bottom only while the user is already near it; scrolling up stops following until the user returns to the bottom.

Shell composition uses the public `ShellRegistryState` functions in `packages/ui/src/components/ui/shell/registry.ts`: `registerDestination` adds or replaces a contribution with its label, order, href, screen and optional context, `selectDestination` records the active destination, `removeDestination` restores the previous valid destination or the first remaining one, and `requestContext`/`closeContext` manage the context pane. The app registers Session workspace, Reading and Models destinations in `apps/app/src/shell/app-shell.tsx`; future plugin panels use the same contract rather than private shell state.

`ModelSelector` is per-session: it shows the active model and reasoning level, exposes an anchored listbox menu on wide viewports and the shared bottom sheet on compact ones, and reports changes only through `onChange`. Unconfigured, unavailable and missing selections show named status and safe reasons; sending is blocked without dispatching, and `Configure` routes to `/settings/models`. The menu supports Arrow/Home/End traversal, Enter/Space selection, Escape dismissal and focus restoration; busy or disabled controls stop opening the menu.

Keyboard shortcuts in the web shell are `Ctrl/Cmd+B` for the sidebar, `Ctrl/Cmd+K` or `/` to focus session search, `Ctrl/Cmd+Shift+O` for a new session and `Ctrl/Cmd+Shift+M` to open model selection (or focus Configure when no model is configured). Shortcuts are ignored while composing or typing in an editable field; Escape and system Back on a compact overlay close only that overlay and restore focus to its opener.

`apps/app/src/shell/model.ts` owns app-local shell state with MobX `observableRef`, `computed` and `actionBound`: sidebar/search/registry state, session list and per-session drafts, transcript state, model catalog and per-session model selections. All history and sends go through the `WorkspaceSource` seam in `workspace-source.ts`. The default `UnavailableWorkspaceSource` returns an empty history and rejects load/send with a stable safe reason; local sessions and drafts stay session-only and are never presented as saved history or fake acknowledgements. A future daemon/sync source replaces the seam without changing screen components.

## Practice

Open Practice from the sidebar. Opening it does not start a connection or create chat history. For local development, build the daemon with `pnpm --filter @ophinion/daemon run build`, then run `OPHINION_DAEMON_PORT=4317 pnpm --filter @ophinion/daemon start`. Connect to `ws://127.0.0.1:4317` and enter the token from `~/.ophinion/runtime/token` (or `runtime/token` under `OPHINION_DATA_DIR`) in the masked field. Keep the token out of URLs, logs and build configuration. Use the actual port if another one is configured. A browser origin must be allowed by the daemon. On a phone, loopback means the phone itself; use a trusted secure endpoint or a local port forward, not an exposed unauthenticated service.

Create a concept on an empty graph or choose a recommendation. Write an explanation before revealing the reference, assess it and save. No model or plugin is required. A reconnect can resolve a pending save within the same app session. If the save is confirmed but progress has not refreshed, refresh the plan rather than submitting again. After a reload, reconnect and check the daemon's plan; the app does not persist credentials or unsent explanations.

## Component previews

Component states are previewed with StoryLite (`pnpm run stories`), not a bespoke gallery route or Storybook. Stories live in `apps/app/stories/`; `Shell.stories.tsx` covers shell regions, compact overlays, busy transcript, long-transcript scroll follow, composer send/stop, model menus and unconfigured/unavailable models. StoryLite runs only in development; story code is excluded from the production app bundle.

## Development and verification

```sh
pnpm install
pnpm run web                 # Expo dev server; open http://localhost:8081/
pnpm run stories             # StoryLite component catalog; open http://localhost:6006/
pnpm run export:web          # export the production web build
pnpm run export:native       # export iOS and Android bundles
pnpm run dev:desktop         # build daemon + desktop and launch Electron against the dev server on 8082
pnpm run build:desktop       # build daemon, Electron main/preload and bundled daemon
pnpm run package:desktop     # export web, build desktop and package the current platform's artifact
pnpm run verify:desktop-artifacts -- --desktop # inspect production web export and Linux desktop artifact
pnpm run test:browser        # Playwright: StoryLite, shell, Reading and Practice with an isolated daemon
pnpm run test:chat           # Playwright: separate web export with a deterministic workspace source, no provider calls
pnpm run ci                  # format, lint, typecheck, Vitest, OpenSpec validation
```

`pnpm run export:native` writes iOS and Android Hermes bundles and assets to `apps/app/dist/native`. Bundle export proves compilation only; safe areas, keyboard movement, navigation, touch hit regions and screen-reader focus still require native targets (Xcode with iOS Simulator or a device for iOS; Android SDK with an emulator or device for Android).

Desktop development and packaging share the same inputs: `pnpm run dev:desktop` builds the daemon and desktop bundles, starts the Expo web development server on port 8082 when it is not already reachable and launches Electron against it (`OPHINION_DESKTOP_DEV_PORT` changes the Expo dev port; `OPHINION_DEV_SERVER_URL` points at an already-running dev server; port 8081 is rejected). `pnpm run build:desktop` builds the daemon, `apps/desktop/dist/main.cjs`, `apps/desktop/dist/preload.js`, the bundled daemon `apps/desktop/dist/daemon/main.mjs` and its unpacked Electron-as-Node runner `apps/desktop/dist/daemon/node-entrypoint-runner.cjs`. A source launch serves `apps/app/dist` from `ophinion://app` when `OPHINION_DESKTOP_LOAD_BUNDLED=1` is set; a packaged build always serves `resources/app-dist`. `pnpm run package:desktop` exports the web build, rebuilds desktop and packages the current platform's electron-builder target (Linux AppImage/deb, macOS dmg/zip, Windows nsis) from those inputs; packaging another platform requires that platform's toolchain. `pnpm run verify:desktop-artifacts -- --desktop` checks the production export and Linux package contents. Desktop runs use `OPHINION_DATA_DIR` (default `~/.ophinion`) for daemon state; smoke runs should isolate `HOME`, XDG config/cache and `OPHINION_DATA_DIR` to temporary directories so user state is untouched. Existing loopback daemon development in [Practice](#practice) still works alongside the desktop IPC endpoint.

Packaging and runtime verification are host-specific: on this Linux host `DISPLAY=:0 OPHINION_DESKTOP_LOAD_BUNDLED=1 OPHINION_DATA_DIR=<temp> XDG_CONFIG_HOME=<temp> electron --remote-debugging-port=<port> apps/desktop` loaded `ophinion://app/` with the restrictive CSP and `nosniff`, a frozen `window.ophinionDesktop` preload bridge, no `require` or `module` in the page and only the Expo `process.env` shim; `desktop.status.get` reported `running`/`owned`, the token was absent from DOM, storage and logs, a second launch exited 0 with one window still focused and the same daemon pid, and SIGTERM exited 0 after removing `instance.json`, `instance.lock` and `daemon.sock` and stopping the daemon. macOS and Windows packaging and runtime smoke require those platforms' toolchains and are not verified on Linux. Routine CI runs desktop typecheck, Vitest (including unit tests and the no-display daemon + bridge end-to-end test) and the desktop bundle build, but not Electron packaging or `verify:desktop-artifacts`; run those locally on a host with the required platform tooling. Code signing, notarization and auto-update are out of scope, so packaged artifacts are unsigned. A desktop package contains the host main/preload/runner, the production web export and the daemon; StoryLite, previews, fixtures, source maps and test files are excluded.

StoryLite lives under `apps/app/.storylite` and reads stories from `apps/app/stories/`; it is a development tool only. Expo Router mounts providers and the shell in `apps/app/app/_layout.tsx`: `/` is the session workspace, `/sessions/[sessionId]` selects a session, `/settings/reading` keeps the reading preferences destination (session-only state and no daemon, plugin or network calls), and `/settings/models` is the honest model configuration destination. The production app starts with empty history and an unconfigured model catalog; there is no component gallery route in the Expo app. Browser tests live in `browser-tests/` and run against the StoryLite dev server for component states and the exported build for the shell and reading flows. Vitest covers tokens/contrast, theme resolution, sizing, shell layout/registry, the reading and shell models, lint guardrails and Node packages.
