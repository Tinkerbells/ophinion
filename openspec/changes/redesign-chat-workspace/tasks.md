# Tasks

## 1. Shared visual foundation

- [x] 1.1 Record the upstream path and revision for each Paseo and React Native Reusables port, review third-party licenses and retain required notices and modification headers with each adaptation.
- [x] 1.2 Implement neutral light and dark defaults, semantic interaction and conversation colors, type roles and radii in `packages/ui`. Update runtime variables, Tailwind bindings and paper overrides together.
- [x] 1.3 Add `class-variance-authority` to `@ophinion/ui`. Use React Native Reusables source by default for utility controls, including button and input primitives behind Button, Field and SearchField. Rewrite styles with NativeWind 4, Tailwind 3 and CVA while preserving shared feedback, semantic APIs and density sizing.
- [x] 1.4 Extend token, contrast, theme and StoryLite control checks for system and paper resolution, overlay theme changes, disabled hue, stable geometry and independent hover, selection and focus.

## 2. Workspace and navigation

- [x] 2.1 Copy and adapt Paseo workspace frame, title bar, sidebar, row and transcript source, reusing existing ports and shell slots. Update layout tests for docked and overlay panes, the 600-unit boundary and the shared 860-unit conversation cap.
- [x] 2.2 Place search and creation above grouped history and destinations below. Implement Recent, accessible busy and active states, shortcut focus and search across collapsed groups without mutating expansion.
- [x] 2.3 Align transcript and composer inside the available pane. Render accessible learner bubbles and unframed explanations; preserve the reading anchor during pane changes and follow incoming content only near the bottom.

## 3. First question and replies

- [x] 3.1 Add transient home text and selection to the shell model. Keep configuration round trips, explicit new sessions, loading routes and missing links distinct in the session route.
- [x] 3.2 Transfer a valid first question and selection into one active session on submit. Cover blank input, unavailable models, duplicate submits, retry in place and independent drafts in `apps/app/src/shell/model.test.ts`.
- [x] 3.3 Port the Paseo composer, toolbar and model picker source. Integrate the named growing field, supported model and reasoning controls, one configuration action and mutually exclusive Send and Stop. Preserve edits during generation, cancellation and failure.
- [x] 3.4 Adapt the model picker and toolbar to keyboard-safe height, internal input scrolling, long labels and focus return without horizontal overflow.

## 4. Acceptance

- [x] 4.0 Verify each workspace port against its recorded source for structure and interactions. Check that styles use NativeWind 4 and Tailwind 3 with Minimal Neutral light and dark tokens, including overlays, without Unistyles, Paseo stylesheets or upstream theme defaults.
- [x] 4.1 Update StoryLite and browser tests for compact and wide layouts with pointer and touch sizing, grouped search, keyboard navigation, pane resizing, scroll position and accessible authors.
- [x] 4.2 Exercise the real app shell from home through configuration, first submit, stop and retry. Check light, dark and paper appearances with an open picker, Reading and Models; verify draft, choice and focus survive theme changes.
- [ ] 4.3 Check narrow iOS and Android layouts with the keyboard open, scaled text and a long multiline draft. Verify reachable toolbar, picker dismissal and minimum 44-unit touch targets; verify 28/32-unit controls on desktop.
- [ ] 4.4 Update `docs/design.md` with the adopted conventions, run `pnpm run ci` and ensure `add-ui-design-system` has supplied the shared-interface baseline before syncing or archiving this change.

## Verification

- Chromium: 18 production shell and Reading checks passed. The separate chat export passed 11 checks with a deterministic workspace source, including stop, retry and theme changes. Production still has no provider configured. No external model requests were made.
- Browser checks cover 28/32-unit pointer controls, 44-unit touch targets, narrow layouts and a long draft in a short viewport. Native keyboard and text scaling remain unverified.
- Updated `docs/design.md` and passed `pnpm run ci`. Keep 4.4 open until the shared-interface baseline is in the main specs.
