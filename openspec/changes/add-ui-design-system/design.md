# Design

## Context

`apps/app` and `packages/ui` currently have only workspace manifests. The root uses strict TypeScript with NodeNext, an explicit build list, recursive package typechecks and Node Vitest discovery limited to `packages/*/src/**/*.test.ts`. CI runs typecheck before the test build. ESLint supplies browser globals but no UI boundaries. The existing MobX sync adapter exposes pending keys and rejection envelopes without React. The plugin client entry is a type contract, not a loader.

## Goals / Non-Goals

**Goals:** Make the public UI package usable by the Expo app without private imports. Keep environment decisions in one place. Exercise real controls in a local reading task and verify them on actual renderers.

**Non-goals:** A second state or transport layer, learner preferences stored on disk, a plugin runtime in the app, a separate desktop component tree, or a port of Paseo's workspace manager. See [proposal](proposal.md) for product scope.

## Decisions

### One Expo application, one source package

Use Expo Router and React Native with React Native Web. Start from the Expo 57 line used by the pinned reference. The orchestrator resolves the matching React, React DOM, React Native, web, safe-area and styling peers from the SDK compatibility matrix, pins them once with pnpm and verifies Expo dependency checks and Metro exports. Do not copy upstream patches, dependency exclusions or a second React instance. Use Expo's monorepo defaults before considering custom resolver paths.

`@ophinion/ui` exposes its public barrel and a pure token entry as workspace source for Metro and type checking. React and the native runtime are peers supplied by the app. Unlike Node packages, these two projects use strict bundler resolution, JSX and no-emit checks; Metro must see platform suffixes and transform the JSX. Keep the root NodeNext defaults and existing build outputs unchanged. Both UI manifests define `typecheck`. Add explicit UI build checks to the root build and a separate app export command. Check a fresh frozen install, not just a tree with old build products.

Use NativeWind v4 with Tailwind v3, the app's Metro and Babel integration, a single global stylesheet and static classes scanned in both workspaces. Avoid the prerelease v5 API and Unistyles. Compile the semantic Tailwind mapping from TS with no app imports. Use runtime variables on each rendering root, including detached overlays. Inline styles are for measured geometry and native props that cannot read classes, not an alternative palette.

### Appearance and reading hierarchy

`packages/ui/src/tokens` owns the palette, semantic colors, type scale, spacing, radii, identity accents and control metrics. Start with warm neutral reading surfaces, dark ink, a restrained teal action, and a high-contrast dark counterpart. Use system fonts, a clear title, smaller section labels and a body measure of about 60 characters. Separate related rows with spacing and thin dividers rather than a card per control. Reserve the strongest filled action for Apply. Use a distinct warm paper theme supplied at runtime to prove this is not a binary switch.

`ThemeProvider` resolves `system`, `light`, `dark` or a supplied theme. Keep theme selection separate from the resolved colors. Validate the entire candidate before publishing, including exact required keys, color syntax and contrast of derived states. Reject with a bounded reason naming the role or pair; retain the current theme. Default to the system appearance on first launch. Reuse the same validator in tests. No remount-by-theme keys.

Use `surface0`, `surface1`, `foreground`, `foregroundMuted`, `accent`, `onAccent`, `border`, `borderFocus`, `statusSuccess`, `statusWarning` and `statusDanger` with their supporting fills. Check sRGB relative luminance after compositing each rendered pair, including hover, selection, pressed states and text over the accent. Require 4.5:1 for active text, 3:1 for essential non-text distinctions. A decorative divider cannot be the only indication of an actionable boundary.

### Size and layout are separate decisions

`LayoutProvider` owns viewport width, safe-area insets, keyboard occlusion and the primary pointer. Width below 600 selects compact layout. Native is touch-primary; web reads the primary pointer media query, not the last pointer event, and cleans up subscriptions. Treat unknown input conservatively as touch. A compact viewport or coarse primary pointer selects touch density. At normal type size default/small pointer heights are 32/28, touch targets at least 44 square, including small icons. Let controls grow for text scaling. Do not overlap hit regions to simulate size.

`ListDetail` shows one pane with a back action when compact and a bounded list beside a flexible detail when wide. Wide tablets deliberately retain both panes with touch controls; Paseo's desktop-only docking rule is not a requirement here. Keep selection, draft and overlay owner above the layout switch. `Screen`, `Stack`, `Inline`, `Section` and `Text` own insets, wrapping, gaps and typography. Safe edges are consumed once per physical root. Account only for keyboard overlap not already removed by viewport resizing.

### Semantic controls and overlay ownership

`packages/ui/src/components/ui` owns raw native controls. `PressHighlight` handles pointer, pressed and focus feedback. `Button` (accent, outline, quiet), `IconButton`, `PressRow`, `Field`, `SearchField`, `SegmentedControl`, `StatusBadge`, `Alert`, `LoadingState` and `EmptyState` expose meaning, labels, state and callbacks rather than arbitrary style overrides. Reserve button label width when busy, block duplicate activation and expose busy state. Disabled treatment changes opacity, not hue. Associate inline field errors with their input. Implement single choice with a named group, selected state and arrow-key navigation. Require accessible names for icon-only actions.

`AdaptiveModalSheet` renders one content tree with a scrollable body and reachable footer. Use a bottom-aligned sheet below 600 and a centered dialog otherwise. No drag dependency is needed for explicit close actions. An app-level overlay owner orders layers by opening order; a child confirmation closes before its parent. Web uses one themed portal root, scoped focus, inert background, Escape handling and opener restoration. Native uses one full-window modal host, accessible top layer, inset-aware keyboard handling and system back dismissal. Isolate DOM and native behavior in platform files. On resize retain the current task and focused field. On dismissal, restore the trigger or focus the selected section heading if the trigger no longer exists. Release listeners, focus scopes and layers on unmount.

### First consumer and state boundaries

The default route is a working reading preferences surface, not a dashboard or a control inventory. The list offers Appearance and Reading. Detail shows the current choice, a short original reading passage and an Edit action. The editor previews the system, light, dark or supplied Paper theme, standard or larger reading text and a custom passage. A blank or whitespace-only passage prevents Apply. A dirty cancel opens a discard confirmation; returning to editing preserves the draft. Apply replaces the session values together, discard restores them together. State explicitly that settings last for this session.

Use an app-local MobX view model for applied and draft values and computed preview; keep ephemeral focus and layout inside UI providers. No daemon writes or fake acknowledgements. StoryLite stories outside the production app compose the same public controls in list/detail and workspace layouts, including a searchable list, multiline composer, empty and error states, and clearly identified examples of stale, unconfirmed and rejected feedback. Use safe public reasons, never exception text. The UI package accepts presentation props and has no dependency on MobX, the plugin host or daemon.

### Adaptation and license map

Use Paseo 0.22.4 at `24017c51a4a9371c662b3b7636b79ee22b87f4ef` read-only. Source paths below are relative to `packages/app/src` upstream.

- Adapt `styles/{theme,derive-colors,identity-colors,theme-contrast.test}.ts` into tokens and contrast tests. Drop syntax highlighting and app identity assets.
- Adapt `styles/density.ts`, `components/ui/{control-sizing,control-geometry,control-geometry.test}.ts`, `components/ui/control-size.tsx` and `shell-layout/viewport-model.ts` into pure sizing rules, layout providers and their tests. Drop workspace solver state and Unistyles breakpoint objects.
- Adapt `components/ui/{button,press-row,form-field,search-field,segmented-control,status-badge,alert}.tsx` and relevant behavior tests to the public control set. Use `components/adaptive-modal-sheet.tsx`, `lib/overlay-root.ts` and `components/ui/floating-panel-portal.tsx` for presentation and focus contracts, not the action system or patched dependencies.
- Consult upstream `docs/design.md` and `docs/floating-panels.md` for the short repo guide `docs/design.md`. Before adapting, inspect source licenses and notices, preserve upstream copyright, Apache text and any applicable notices, mark modified files including tests and extend `THIRD_PARTY_NOTICES.md`. Exclude third-party implementations, upstream branding, assets and copy.

### Enforcement and verification

Use the existing ESLint configuration to enforce raw-control imports only in the primitives layer, palette literals only in tokens, and viewport/input/platform decisions only in environment adapters. Restrict screen composition to public UI imports and token-based layout props; reject arbitrary spacing, responsive classes, dynamic palette classes and raw style escapes. Exercise the rules on failing and passing snippets, including aliased imports. Keep generated Metro output out of source checks.

Use Node Vitest for contrast, density, viewport, state transitions and lint cases. Include app tests explicitly. Run Playwright against the StoryLite development server for component story interactions and the exported production build for the reading flow. Keep stories out of the production Expo app; it has no component catalog route. Provide a separate browser command and CI step with a pinned browser install. Verify compact and wide layouts, fine and coarse pointers, system changes, theme rollback, validation, nested focus, state stability and large text. Export both native bundles and check the same flows on iOS and Android. A bundle or browser emulation is not evidence of native hit testing, screen reader behavior or keyboard movement.

## Risks / Trade-offs

- Metro or the styling compiler misses workspace files → verify generated styles and native exports early with one shared control before expanding the library.
- Nested portals lose theme, focus or keyboard context → one owner per app, explicit root variables and tests that open a confirmation, resize and close twice.
- Large text exceeds a narrow pane → use minimum heights, wrapping actions and vertical scrolling; check 320 units at double text size.
- A preview is mistaken for persisted data → label session scope and keep state examples out of the default route.

## Migration Plan

The existing packages have no rendered consumers to migrate. Land the toolchain and token contract before dependent controls, then the app and guardrails. Roll back the app and UI changes together with their dependency and CI edits; no daemon schema, stored data or protocol migration is required.
