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

Use Minimal Neutral for light and dark. System follows the device; paper keeps a warm reading surface. Adapt general controls from React Native Reusables and workspace components from Paseo inside `@ophinion/ui`. Keep source paths, revisions and license notices with the ports. Express styles in NativeWind 4 and Tailwind 3 with semantic tokens and CVA variants, not upstream themes or Unistyles.

`surface0` is the canvas; `surface1` is raised content. Use `foreground` for reading, `foregroundMuted` for supporting text and `accent` for the primary action and selection. Check text against its rendered background at 4.5:1 and essential markers at 3:1. Themes change in place, including overlays. Do not specify palette literals in screens.

Spacing steps are multiples of four logical units. `Stack` and `Inline` gap props accept a spacing step key from `@ophinion/ui/tokens` such as `4` for 16 units. `LayoutProvider` owns the 600-unit split, primary input and keyboard baseline across rotation. A narrow window or a touch-first tablet gets at least 44 by 44 targets. Wide pointer controls align at 32 or 28 units. These are minimum heights, not text clipping boxes. Safe areas and keyboard overlap belong to the screen/overlay root or `ShellFrame`, never more than one owner for the same content.

## Control hierarchy

- `Button`: accent for the single primary action, outline for an alternative, quiet for cancellation; `sm` for dense rows and `md` for primary actions.
- `IconButton`: square labeled shortcut; pass an icon node and always provide `label`.
- `PressRow`: navigation or selection row; shows a check mark and selected fill, and exposes `aria-current` to assistive technology.
- `Field` / `SearchField`: always visible label, optional multiline and larger text, inline error linked with `aria-describedby` and `aria-invalid`. `SearchField` includes a labeled clear action.
- `Checkbox` and `Switch`: expose a label and checked state. On web, Space and Enter toggle the focused control. Disabled controls stay out of the tab order.
- `SegmentedControl`: named exclusive radio group with roving focus. On web, Arrow keys, Home, End, Enter and Space change or confirm the choice; selected state is exposed with `aria-checked`.
- `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`: text or accessible name always distinguishes the state; color is never the only cue. `SegmentedControl` exposes `aria-checked` on web and increment/decrement accessibility actions with focus feedback on native.

## Overlay ownership

`AdaptiveModalSheet` opens at 65% of the available height below 600 units. Drag the handle up to expand to 90%, or down to return or dismiss. At 600 or wider, dialogs fade into the center, up to 520 units wide and 85% of the available height. Both presentations keep the title and footer in reach while the body scrolls. Web uses native `<dialog>.showModal()` in a shared `#overlay-root` portal with `ThemeSurface` variables, inert background, Escape cancellation, focus cycling within the top dialog and opener or heading restoration. Native uses one full-window `Modal` per sheet with system Back and accessibility focus. Nested sheets are rendered as children of their parent; only the top sheet handles Escape and tab navigation.

## Application shell

`ShellFrame` keeps the leading `ShellSidebar`, central workspace and optional trailing context pane mounted across resizes. Below 600 units the active pane fills the viewport. At 600 or wider the sidebar docks at up to 320 units, shrinking to 200 to leave 400 for the workspace. Context uses up to 320 units, shrinking to 240 to leave 360 for conversation. When both panes cannot fit, context overlays the workspace so the requested sidebar stays docked. The frame consumes safe-area and keyboard insets once. Drafts, search text, scroll position and focus survive changes in presentation.

`ShellSidebar` keeps search and creation above scrolling history and destinations below. Use Recent for sessions without a known goal. Search includes collapsed groups without changing their expansion. Use a filled row for selection, not a checkmark. Announce busy state independently of selection.

`SessionWorkspace` aligns transcript and bottom `Composer` in one centered column up to 860 units wide. Use a compact title, filled learner bubbles and unframed explanations. Keep authors accessible. Follow new messages only when the reader is already near the bottom.

Home accepts a first draft before model configuration. Opening it does not create history. Keep draft, model choice and attachments through configuration and transfer them on first send. The growing message input has a programmatic label; in the normal composer keep its toolbar visible and replace Send with Stop while busy. Editing the next draft must not interrupt a response. A failed send shows a safe reason and retry action: Try sending again for the retained submission, or Send edited draft when the draft was restored, without losing text typed while waiting. Session routes distinguish loading, a load failure with Try again, and a missing session with Start a new session and Back to workspace.

Copy sends only the message’s own text to the clipboard (Copy turn on explanations, Copy message on other messages). Fork is offered on explanations and starts an independent local session titled `Branch of <title>` with the conversation through that reply and the same model choice. Leave later turns and the original draft behind. Show only reasoning levels supported by the selected model. The context ring uses reported token usage and the model window, shows a hover or focus card with pointer input and uses the shared sheet with touch input, and treats missing usage as unknown, not zero.

Use the plus button to attach images or study files to a local draft. The menu offers Add image and Upload files, but picking stays local and nothing is uploaded. Review or remove attachments as chips before sending; on compact layouts an overflowing set collapses into a summary that opens the shared sheet. The interface does not record audio; the microphone remains disabled and labeled Dictation unavailable until dictation is available.

On compact layouts, open the model sheet to adjust reasoning. Ordered reasoning levels use a stepped scale, shorter choices use pills and longer or larger sets use an exclusive radio list. Expand drafts longer than two rendered lines with Fullscreen; the expanded composer replaces the toolbar with the exit action and Send/Stop while keeping the input and any failure notice reachable, and Escape on the web or system Back exits it and returns focus to the composer. On desktop, keep the model and reasoning dropdowns anchored even while a keyboard is open. The normal composer keeps attachment, model, inline reasoning when offered, context usage, microphone and Send/Stop controls on one line. On the web, Enter submits while Shift+Enter or IME composition inserts a newline, and Alt+L focuses the message field instead of using the browser’s Ctrl+L address-bar shortcut.

Shell composition uses the public `ShellRegistryState` functions in `packages/ui/src/components/ui/shell/registry.ts`: `registerDestination` adds or replaces a contribution with its label, order, optional icon, href, screen and optional context; `selectDestination` records the active destination and closes an open context request; `removeDestination` restores the previous valid destination or the first remaining one; and `requestContext`/`closeContext` manage the context pane. The app registers route-backed Session workspace, Reading and Models destinations in `apps/app/src/shell/app-shell.tsx` with `screen: null` and renders the active route in the workspace; future plugin panels pass `screen` directly and use the same contract rather than private shell state.

`ModelSelector` is per-session: it shows the active model and inline reasoning level, exposes anchored model and reasoning listbox dropdowns on desktop even while a keyboard is open, and uses the shared bottom sheet on compact layouts, where the model sheet includes reasoning. It reports changes only through `onChange`. Unconfigured, unavailable and missing selections show named status and safe reasons; sending is blocked without dispatching, and `Configure` routes to `/settings/models`. Menus support Arrow/Home/End traversal, Enter/Space selection, Escape dismissal and focus restoration; busy or disabled controls stop opening a menu.

Keyboard shortcuts in the web shell are `Ctrl/Cmd+B` for the sidebar, `Ctrl/Cmd+K` or `/` to focus session search, `Ctrl/Cmd+Shift+O` for a new session and `Ctrl/Cmd+Shift+M` to open model selection (or focus Configure when no model is configured). Shortcuts are ignored while composing or typing in an editable field; Escape and system Back on a compact overlay close only that overlay and restore focus to its opener.

`apps/app/src/shell/model.ts` owns app-local shell state with MobX `observableRef`, `computed` and `actionBound`: sidebar/search/registry state, session list and per-session drafts, attachments, transcript and failure state, model catalog and per-session model selections. All history and sends go through the `WorkspaceSource` seam in `workspace-source.ts`. The default `UnavailableWorkspaceSource` returns an empty history and rejects load/send with a stable safe reason; local sessions, drafts and attachments stay session-only and are never presented as saved history or fake acknowledgements. A future daemon/sync source replaces the seam without changing screen components.

## Practice

Open Practice from the sidebar. Opening it does not start a connection or create chat history. For local development, build the daemon with `pnpm --filter @ophinion/daemon run build`, then run `OPHINION_DAEMON_PORT=4317 pnpm --filter @ophinion/daemon start`. Connect to `ws://127.0.0.1:4317` and enter the token from `~/.ophinion/runtime/token` (or `runtime/token` under `OPHINION_DATA_DIR`) in the masked field. Keep the token out of URLs, logs and build configuration. Use the actual port if another one is configured. A browser origin must be allowed by the daemon. On a phone, loopback means the phone itself; use a trusted secure endpoint or a local port forward, not an exposed unauthenticated service.

Create a concept on an empty graph or choose a recommendation. Write an explanation before revealing the reference, assess it and save. No model or plugin is required. A reconnect can resolve a pending save within the same app session. If the save is confirmed but progress has not refreshed, refresh the plan rather than submitting again. After a reload, reconnect and check the daemon's plan; the app does not persist credentials or unsent explanations.

## Graph

Open Graph from the sidebar. Graph, Practice and Placement share one explicit session-only learning connection: opening any of them does not connect, connecting from one keeps the confirmed graph and plan available after switching destinations, and disconnecting in one clears the connection and confirmed data for all of them. Credentials stay in memory and the token clears from the form on handoff. Disconnect is unavailable while a graph write is pending.

Graph lists the daemon's confirmed concepts grouped by topic with each concept's mastery and prerequisites, and distinguishes loading, failed and empty states. Search filters the confirmed list without changing an open draft. Create a concept with a nonblank bounded title, optional description and optional topic defaulting to `general`; edit title, description or topic without changing the concept's identity, prerequisites or attempt history. Each write is single-flight, claims inclusion only after the daemon confirms and refreshes, and keeps the draft and stable identity on refusal or an uncertain acknowledgement; refresh reconciles before retrying. Live authoritative updates refresh the list without overwriting an unsaved edit, and a removed concept shows an unavailable state that returns to the graph while keeping the draft until then.

In the edit sheet, prerequisites list other confirmed concepts and exclude the concept itself. A missing concept, self-link or cycle is refused with a safe explanation while the chosen selection stays in place. Removal requires confirmation and lists concepts that still depend on the concept; the daemon refuses removal while dependents remain, so those links must be removed first. An accepted removal clears the concept's unsaved edit and removes it from the list only after the graph refreshes.

## Placement

Open Placement from the sidebar. Placement uses the same shared connection and confirmed concepts; selecting a concept records nothing. The list groups concepts by topic with current mastery and distinguishes loading, failed and empty states.

Choose a concept to diagnose, write an optional bounded explanation, reveal the reference only when requested, and choose an explicit `Correct`, `Partial` or `Incorrect` self-assessment. A missing assessment blocks saving and keeps the explanation; revealing the reference keeps the explanation editable and identifies a missing reference. Each explicit submission records at most one diagnostic attempt, and duplicate actions stay disabled while saving. Correct placement shows mastered by diagnostic after the refreshed graph arrives; partial or incorrect shows learning with re-explanation required and does not unlock dependents. A lost acknowledgement refreshes and reconciles once without resubmitting. If the selected concept is removed before submission, Placement keeps the draft separately and offers a return to the concepts list without substituting another concept. Disconnect is unavailable while an attempt is pending.

After confirmation Placement shows the recorded outcome, refreshed mastery and topic, and explicit Diagnose another and Back to concepts actions. It never submits another attempt automatically.

## Component previews

Check both the embedded story (`#/story/…`) and standalone canvas (`#/canvas/…`). Component examples use a centered, bounded column. Full-screen examples use the preview viewport, not the browser window around it. `Checkbox` demonstrates independent choices and `Switch` demonstrates settings that take effect immediately.

Use Reanimated for shared control feedback and panel transitions. Focus indicators appear immediately. Respect reduced motion and keep actions usable during transitions. Wide model and reasoning menus stay anchored to their controls; keyboard overlap limits their height. Compact layouts combine these choices in a sheet. Context usage appears on hover or focus with a pointer and on press with touch.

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
pnpm run test:browser        # Playwright: StoryLite, shell, Reading, Practice, Graph and Placement with an isolated daemon
pnpm run test:chat           # Playwright: separate web export with a deterministic workspace source, no provider calls
pnpm run ci                  # format, lint, typecheck, Vitest, OpenSpec validation
```

`pnpm run export:native` writes iOS and Android Hermes bundles and assets to `apps/app/dist/native`. Bundle export proves compilation only; safe areas, keyboard movement, navigation, touch hit regions and screen-reader focus still require native targets (Xcode with iOS Simulator or a device for iOS; Android SDK with an emulator or device for Android). Native keyboard movement and screen-reader focus for Graph and Placement remain unverified on this Linux host.

Desktop development and packaging share the same inputs: `pnpm run dev:desktop` builds the daemon and desktop bundles, starts the Expo web development server on port 8082 when it is not already reachable and launches Electron against it (`OPHINION_DESKTOP_DEV_PORT` changes the Expo dev port; `OPHINION_DEV_SERVER_URL` points at an already-running dev server; port 8081 is rejected). `pnpm run build:desktop` builds the daemon, `apps/desktop/dist/main.cjs`, `apps/desktop/dist/preload.js`, the bundled daemon `apps/desktop/dist/daemon/main.mjs` and its unpacked Electron-as-Node runner `apps/desktop/dist/daemon/node-entrypoint-runner.cjs`. A source launch serves `apps/app/dist` from `ophinion://app` when `OPHINION_DESKTOP_LOAD_BUNDLED=1` is set; a packaged build always serves `resources/app-dist`. `pnpm run package:desktop` exports the web build, rebuilds desktop and packages the current platform's electron-builder target (Linux AppImage/deb, macOS dmg/zip, Windows nsis) from those inputs; packaging another platform requires that platform's toolchain. `pnpm run verify:desktop-artifacts -- --desktop` checks the production export and Linux package contents. Desktop runs use `OPHINION_DATA_DIR` (default `~/.ophinion`) for daemon state; smoke runs should isolate `HOME`, XDG config/cache and `OPHINION_DATA_DIR` to temporary directories so user state is untouched. Existing loopback daemon development in [Practice](#practice) still works alongside the desktop IPC endpoint.

Packaging and runtime verification are host-specific: on this Linux host `DISPLAY=:0 OPHINION_DESKTOP_LOAD_BUNDLED=1 OPHINION_DATA_DIR=<temp> XDG_CONFIG_HOME=<temp> electron --remote-debugging-port=<port> apps/desktop` loaded `ophinion://app/` with the restrictive CSP and `nosniff`, a frozen `window.ophinionDesktop` preload bridge, no `require` or `module` in the page and only the Expo `process.env` shim; `desktop.status.get` reported `running`/`owned`, the token was absent from DOM, storage and logs, a second launch exited 0 with one window still focused and the same daemon pid, and SIGTERM exited 0 after removing `instance.json`, `instance.lock` and `daemon.sock` and stopping the daemon. macOS and Windows packaging and runtime smoke require those platforms' toolchains and are not verified on Linux. Routine CI runs desktop typecheck, Vitest (including unit tests and the no-display daemon + bridge end-to-end test) and the desktop bundle build, but not Electron packaging or `verify:desktop-artifacts`; run those locally on a host with the required platform tooling. Code signing, notarization and auto-update are out of scope, so packaged artifacts are unsigned. A desktop package contains the host main/preload/runner, the production web export and the daemon; StoryLite, previews, fixtures, source maps and test files are excluded.

StoryLite lives under `apps/app/.storylite` and reads stories from `apps/app/stories/`; it is a development tool only. Expo Router mounts providers and the shell in `apps/app/app/_layout.tsx`: `/` is the session workspace, `/sessions/[sessionId]` selects a session, `/practice` is the Practice destination, `/graph` is the Graph destination, `/placement` is the Placement destination, `/settings/reading` keeps the reading preferences destination (session-only state and no daemon, plugin or network calls), and `/settings/models` is the honest model configuration destination. The production app starts with empty history and an unconfigured model catalog; there is no component gallery route in the Expo app. Browser tests live in `browser-tests/` and run against the StoryLite dev server for component states and the exported build for the shell and reading flows. Vitest covers tokens/contrast, theme resolution, sizing, shell layout/registry, the reading and shell models, lint guardrails and Node packages.
