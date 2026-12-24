# Tasks

## 1. Direction, tokens and provenance — orchestrator

- [ ] 1.1 Confirm `docs/direction.md` records the application shell and that `add-ui-design-system` has delivered the shared controls, overlays, browser runner and app route baseline. Verify `openspec validate add-ui-design-system --strict`, the UI package typecheck and the existing browser smoke suite pass before changing the app shell.
- [ ] 1.2 Record the Paseo adaptation map in `design.md` against the pinned commit and confirm LearnHarness remains a read-only reference with no copied files or assets. Verify `THIRD_PARTY_NOTICES.md` and file headers match the adapted shell files as they land; grep for new files without the required notice and report the result.
- [ ] 1.3 Add shell geometry metrics (`sidebarWidth`, `contextWidth`, `topBarHeight`, `minCenterWidth`) to `packages/ui/src/tokens` and export the shell module through `@ophinion/ui`. Verify token/typecheck tests, `pnpm --filter @ophinion/ui run typecheck`, and ESLint/prettier on the touched files pass.

## 2. Shell geometry and regions — UI worker

- [ ] 2.1 Implement the pure shell layout function: compact/wide placement, sidebar dock/overlay, context dock only when center remains at least 480 units, and center width. Add unit tests for 599/600 widths, docked context fitting versus overlaying, unknown inputs and sidebar/context combinations. Verify `pnpm exec vitest run` on the shell layout tests.
- [ ] 2.2 Implement persistent region slots and the overlay/drawer presentation with shared overlay ownership, Escape/system Back dismissal, focus trap and opener restoration. Add tests for switching dock/overlay/hidden without unmounting children, hidden regions being removed from interaction and accessibility, and focus restoration. Verify targeted shell tests and `pnpm --filter @ophinion/ui run typecheck`.
- [ ] 2.3 Implement the shell destination registry and context-request state: registration order, selected destination, removal fallback and context request cleanup. Add unit tests for selecting, removing selected and non-selected entries, ordering and empty registry. Verify `pnpm exec vitest run` on the shell registry tests.

## 3. Sidebar — UI worker

- [ ] 3.1 Implement `ShellSidebar` from public primitives: new-session action, labeled search, recent-session rows with active and busy accessible state, navigation destinations, and compact/wide presentation. Add tests for search filtering, no-match, empty/loading/error states, busy non-color feedback and touch/pointer sizing. Verify shell unit tests and the sidebar browser cases.
- [ ] 3.2 Wire keyboard behavior for the sidebar: toggle shortcut, search focus, logical row traversal, compact overlay close after selection, Escape and focus return, and shortcuts ignored while composing in a text field. Add browser tests for keyboard-only navigation at compact and wide widths. Verify `pnpm exec playwright test` on the shell sidebar cases.

## 4. Session workspace and composer — UI worker

- [ ] 4.1 Implement the shared workspace top bar, transcript area and bottom composer using public primitives and shell tokens. Add tests for empty-session guidance, role-labelled message rows, bottom-follow behavior, no follow after scrolling up, and composer reachability with keyboard insets. Verify shell unit tests and the workspace browser cases.
- [ ] 4.2 Implement per-session drafts, send-once busy state and stop without clearing the next draft. Add tests covering draft isolation across sessions, duplicate-send prevention, stop behavior, and survival through compact/wide resize with scroll and focus retained. Verify targeted unit and browser cases.
- [ ] 4.3 Verify the shell at 320 units with doubled text, wide touch tablet sizing and fine-pointer desktop sizing; record screenshots or Playwright assertions for the top bar, transcript and composer bounds. Fix clipping, double inset consumption or unreachable actions before marking complete.

## 5. Model selection — UI worker

- [ ] 5.1 Implement the anchored menu and compact sheet presentation with listbox/radio semantics, keyboard navigation, selection, Escape dismissal and focus restoration. Add tests for arrow/Home/End/Enter/Space, busy/disabled options and returning focus to the trigger. Verify the overlay/menu unit and browser cases.
- [ ] 5.2 Implement `ModelSelector` for model and reasoning level: current selection, configured options, unavailable status, unconfigured state and send blocking with a safe reason and configuration action. Add tests that a selection changes only the active session and that no usable model blocks sending without dispatching. Verify targeted unit and browser cases.
- [ ] 5.3 Exercise loading, empty catalog, unreachable provider, secret-free reasons and switching sessions while the menu is open on compact and wide viewports. Verify the focused model and composer controls remain reachable and no provider details appear in rendered text or accessibility names.

## 6. App integration — orchestrator and app worker

- [ ] 6.1 Implement `ShellModel` and the `WorkspaceSource` contract in `apps/app/src/shell`: sidebar state, destination/session state, per-session drafts and model selections, empty/disconnected states and session-only drafts. Add model unit tests for draft isolation, model selection isolation, destination fallback and honest unconfigured state. Verify `pnpm exec vitest run` on the app shell tests.
- [ ] 6.2 Mount the shell in the Expo Router root layout and add routes for the session workspace, session selection and the existing reading preferences destination. Keep the reading screen's local behaviour and copy intact; verify routes, successful navigation, compact overlay close and provider/theme isolation. Verify app typecheck and the app navigation browser cases.
- [ ] 6.3 Document shell composition, regions, slot registration, model selection and the app-local data boundary in `docs/design.md`. Verify the documented commands and run Prettier on the changed docs.
- [ ] 6.4 Export the web build and both native bundles, then run the shell browser suite against the production web build. Verify the default route does not claim saved history or model configuration that does not exist; report native device gaps separately from bundle success.

## 7. Review and integration — reviewer and orchestrator

- [ ] 7.1 Read-only reviewer checks the integrated diff against `specs/workspace-shell/spec.md`, `design.md`, `tasks.md`, the design-system primitives and the Paseo/LearnHarness license map. Verify findings report file/line and severity, and include no fixes.
- [ ] 7.2 Orchestrator resolves accepted review findings, then reruns affected shell unit tests, browser cases and typechecks. Verify every finding has a resolution or explicit accepted-risk note.
- [ ] 7.3 Run `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, targeted shell/UI/app tests, browser tests, `openspec validate add-workspace-shell --strict` and `pnpm run ci` after the last edit. Verify the named edge cases explicitly: 599/600 resize, 320-unit doubled text, sidebar overlay Escape/Back, focus return, draft isolation, per-session model isolation, unavailable model and safe error text.
- [ ] 7.4 Commit verified work with conventional commits, selective to this change. Verify `git status` and the pushed commit contain no unrelated changes.

## Workflow follow-up

- Request explicit confirmation before archiving `add-workspace-shell`.
- Propose the chat plugin and LLM gateway UI wiring as separate changes; this change must not add fake messages, provider secrets or real network calls.
