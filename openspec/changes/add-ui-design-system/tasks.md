# Tasks

## 1. Workspace and public boundary — orchestrator

- [x] 1.1 Resolve and pin Expo, React, React Native, web, safe-area, MobX bindings and styling peers. Verify a frozen pnpm install and Expo dependency checks without upstream patches or duplicate React runtimes.
- [x] 1.2 Configure `apps/app` and `packages/ui` manifests, public source exports, strict bundler TSX checks, Metro, Babel, Tailwind scanning and the root scripts. Verify both packages can typecheck before a root build and existing Node packages still build.
- [x] 1.3 Configure app and package Vitest discovery, a separate Playwright project and a browser CI step. Confirm the projects discover their intended suites as each lands and do not run browser cases as Node tests.
- [x] 1.4 Inspect the pinned upstream license, notices and third-party boundaries. Give each worker a source map and modification-header convention; verify the Apache text and locations in `THIRD_PARTY_NOTICES.md` as adapted files land.

## 2. Theme and environment contracts — parallel, disjoint owners

- [x] 2.1 Theme worker: implement semantic tokens and generated styling inputs in `packages/ui/src/tokens`. Run contrast tests for light, dark and Paper including composited control states, focus, on-accent text and failing pairs.
- [x] 2.2 Theme worker: after 2.1, implement `packages/ui/src/theme` runtime resolution and validation. Test system changes, explicit override, malformed and incomplete inputs, rejection without partial updates and recovery with a valid theme.
- [x] 2.3 Environment worker: implement `packages/ui/src/environment` viewport, safe-area, keyboard and input adapters. Test 599/600 widths with fine and coarse pointers, unknown input, native touch, viewport resizing and overlapping inset consumption.
- [x] 2.4 Orchestrator: expose the agreed contracts through the public barrel, mount the providers in the Expo root layout and document token roles, text hierarchy, spacing and density in `docs/design.md`. Typecheck the root layout and confirm no theme values are duplicated in CSS.
- [x] 2.5 Orchestrator: wire the StoryLite component catalog and Playwright server before the control suites. Controls worker: land the shared button first. Verify its generated styles, theme switch and real press action on web, then export iOS and Android bundles before expanding the control set.

## 3. Shared controls and layout — after the provider contracts

- [x] 3.1 Controls worker: own `packages/ui/src/components/ui/controls` and the controls browser suite. Implement press feedback, buttons, rows, labeled fields, search and single-choice controls. Test accessible names, focus, arrow keys, disabled and busy repeat presses, errors, aligned heights and stable bounds.
- [x] 3.2 Layout worker: own `packages/ui/src/components/ui/layout` and `feedback` plus their browser suite. Implement screen, stacks, text, sections, adaptive list/detail, alerts, badges, loading and empty states. Verify compact back navigation, selection on resize, readable feedback and wrapping at double text size.
- [x] 3.3 Overlay worker: own `packages/ui/src/components/ui/overlays` and the overlay suite. Implement the themed portal and native modal hosts, shared sheet/dialog content and nested dismissal. Verify top-layer interaction, focus containment, opener and fallback restoration, resize, keyboard overlap and teardown.
- [x] 3.4 Orchestrator: integrate each public export and StoryLite story as it lands, document control hierarchy, input behavior and overlay ownership, and enforce boundaries in ESLint. Run positive and negative cases for raw and aliased controls, literal colors, dynamic palette classes, off-scale spacing, raw styles, responsive classes, private imports and screen-level platform or breakpoint forks.

## 4. Reference application — after public controls are available

- [x] 4.1 App worker: implement the session-only reading preferences model and Expo screen under `apps/app/src`. Test edits, whitespace validation, apply, reopen, dirty cancel, return to editing and confirmed discard of all draft values together.
- [x] 4.2 App worker: complete the StoryLite catalog from public exports, including searchable list/detail, workspace and composer, empty, loading, error, stale, unconfirmed and rejected examples. Verify text distinguishes states without color, rejection copy excludes exception details, no daemon is needed and stories are outside the production app.
- [x] 4.3 Orchestrator: connect the default route, document launch, export, story preview and verification commands and run both browser suites. Verify the production reading flow labels session scope and makes no service calls. In StoryLite, change themes with a focused field and check selection, caret, icon, overlay and feedback colors without losing the draft.

## 5. Integrated verification — reviewer and orchestrator

- [x] 5.1 Read-only reviewer: compare the implementation against every scenario and the pinned license map. Orchestrator resolves findings and verifies the relevant regression cases and attribution before committing.
- [x] 5.2 Orchestrator: exercise compact and wide web layouts with both fine and coarse input, including a wide tablet, 320-unit reflow, 599/600 resize during editing, nested dialogs, live theme changes and keyboard-only completion. Inspect screenshots, actual hit regions and focus order, not just snapshots of markup.
- [ ] 5.3 Orchestrator: export iOS and Android bundles, then verify on native targets that safe areas, keyboard movement, navigation, touch hit regions and screen reader focus work. Record the devices and outcomes separately from web and bundle results.
  - Bundle check: `pnpm run export:native` produced both iOS and Android Hermes bundles. No native device or simulator was available for acceptance; browser touch checks do not establish native behavior.
- [x] 5.4 Orchestrator: run package typechecks, targeted tests, browser tests, `openspec validate add-ui-design-system --strict` and `pnpm run ci` after integration. Commit only verified changes by ownership and confirm the GitHub push.

## Workflow follow-up

- Request confirmation before archiving the completed change.
