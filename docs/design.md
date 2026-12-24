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

Spacing steps are multiples of four logical units. `Stack` and `Inline` gap props accept a spacing step key from `@ophinion/ui/tokens` such as `4` for 16 units. `LayoutProvider` owns the 600-unit split, primary input and keyboard baseline across rotation. A narrow window or a touch-first tablet gets at least 44 by 44 targets. Wide pointer controls align at 32 or 28 units. These are minimum heights, not text clipping boxes. Safe areas and keyboard overlap belong to the screen or overlay root, never both on the same content.

## Control hierarchy

- `Button`: accent for the single primary action, outline for an alternative, quiet for cancellation; `sm` for dense rows and `md` for primary actions.
- `IconButton`: square labeled shortcut; pass an icon node and always provide `label`.
- `PressRow`: navigation or selection row; shows a check mark and selected fill, and exposes `aria-current` to assistive technology.
- `Field` / `SearchField`: always visible label, optional multiline and larger text, inline error linked with `aria-describedby` and `aria-invalid`. `SearchField` includes a labeled clear action.
- `SegmentedControl`: named exclusive radio group with roving focus. On web, Arrow keys, Home, End, Enter and Space change or confirm the choice; selected state is exposed with `aria-checked`.
- `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`: text or accessible name always distinguishes the state; color is never the only cue. `SegmentedControl` exposes `aria-checked` on web and increment/decrement accessibility actions with focus feedback on native.

## Overlay ownership

`AdaptiveModalSheet` renders a bottom-aligned sheet below 600 units and a centered dialog at 600 or wider, with one title, scrollable body and reachable footer. Web uses native `<dialog>.showModal()` in a shared `#overlay-root` portal with `ThemeSurface` variables, inert background, Escape cancellation, focus cycling within the top dialog and opener or heading restoration. Native uses one full-window `Modal` per sheet with system Back and accessibility focus. Nested sheets are rendered as children of their parent; only the top sheet handles Escape and tab navigation.

## Development and verification

```sh
pnpm install
pnpm run web                 # Expo dev server; open http://localhost:8081/
pnpm run stories             # StoryLite component catalog; open http://localhost:6006/
pnpm run export:web          # export the production web build
pnpm run export:native       # export iOS and Android bundles
pnpm run test:browser        # Playwright: StoryLite previews + exported production reading flow
pnpm run ci                  # format, lint, typecheck, Vitest, OpenSpec validation
```

StoryLite lives under `apps/app/.storylite` and reads stories from `apps/app/stories/`; it is a development tool only. The production `/` route is the local reading preferences surface; it uses session-only state and makes no daemon, plugin or network calls. There is no component gallery route in the Expo app. Browser tests live in `browser-tests/` and run against the StoryLite dev server for component states and the exported build for the reading flow. Vitest covers tokens/contrast, theme resolution, sizing, the reading model, lint guardrails and Node packages.
