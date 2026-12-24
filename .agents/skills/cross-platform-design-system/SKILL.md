---
name: cross-platform-design-system
description: Build or port a shared design system for desktop, mobile, and web using React Native + Expo + NativeWind (or Tailwind-style RN styling), based on Paseo's open-source architecture. Use when creating a cross-platform UI layer, porting Paseo's tokens/primitives, adopting NativeWind/Uniwind, or replacing Unistyles with a className-based system. Includes direct-copy guidance under Apache-2.0.
license: Apache-2.0
metadata:
  author: omp
  version: "1.0.0"
---

# Cross-Platform Design System

Create a Paseo-style design system: one React Native codebase for iOS, Android, web, and Electron desktop, with a real design system instead of screen-by-screen styling. This skill assumes Tailwind-style classes (NativeWind/Uniwind) for styling, while keeping Paseo's tokens, semantic primitives, layout providers, and platform rules.

## Rule 0: Copy First, Adapt Second

Paseo (`getpaseo/paseo`) is licensed under **Apache License 2.0** except for third-party components, which keep their own licenses. Direct copying is permitted and is the intended starting point for this skill.

When you copy from Paseo:

1. Read the source `LICENSE` and the license of any third-party component you copy.
2. Keep the Apache-2.0 license text and copyright notices with the copied source.
3. Add a prominent notice to modified files that they were changed.
4. Preserve any `NOTICE` / attribution material if the upstream copy includes it.
5. Do not copy Paseo's name, logo, app icons, marketing copy, or brand assets into a product of your own; Apache-2.0 does not grant trademark rights.

Copy the layer, not the whole repository. Start from the source map at the bottom of this skill, copy the tokens, primitives, docs, tests, and layout contracts, then adapt the styling implementation to NativeWind/Tailwind.

## Architecture

Use one shared UI tree on every platform:

```text
Expo Router + React Native app (packages/app)
        |
        +-- iOS / Android        native React Native
        +-- Web                  react-native-web
        +-- Desktop              Electron wrapper around the web build
        +-- Experimental native  optional GPUI / other renderer
```

The design system has four layers. NativeWind replaces only layer 1's syntax; do not skip the other three.

1. **Tokens and themes** — colors, typography, spacing, radii, density, status colors, identity colors.
2. **Semantic primitives** — `Button`, `Field`, `SearchField`, `PressHighlight`, `PressRow`, `DropdownMenu`, `Combobox`, `AdaptiveModalSheet`, `Alert`, `StatusBadge`, `Pill`, `SegmentedControl`, `Tooltip`, etc.
3. **Layout and environment** — compact/wide layout, safe areas, keyboard, pointer vs touch sizing, overlay layers.
4. **Platform behavior** — `.web.tsx`, `.native.tsx`, `.android.tsx` files for hit testing, ripples, portals, focus, and keyboard, never for choosing a different visual identity.

## Recommended Stack

- **Runtime:** Expo + React Native + `react-native-web`; Electron for desktop.
- **Styling:** NativeWind v4 (stable) or Uniwind when Tailwind v4 is required. NativeWind v5 is pre-release; do not choose it for a production baseline without accepting that risk.
- **Variants:** `tailwind-variants` or `cva` inside primitives.
- **Motion and gestures:** `react-native-reanimated`, `react-native-gesture-handler`.
- **Overlays:** `@gorhom/bottom-sheet` plus custom modal/portal/focus layer.
- **Icons:** `lucide-react-native`.
- **Lists:** a virtualized RN list such as Legend List.
- **Editors/terminals:** CodeMirror/Tiptap/xterm or native renderers behind platform files.

## Workflow

### 1. Set the source of truth for tokens

Copy Paseo's token structure, then make TS the single source of truth:

- Copy the palette, semantic token model, derived colors, and contrast tests from `packages/app/src/styles/theme.ts`, `derive-colors.ts`, and `theme-contrast.test.ts`.
- Keep semantic tokens (`surface0`, `foreground`, `foregroundMuted`, `border`, `borderAccent`, `borderFocus`, `statusSuccess`, `statusDanger`, `accent`) instead of styling with palette values directly.
- Generate CSS variables / Tailwind theme values from the TS tokens at build time. Do not maintain a second hand-written palette in CSS.
- Include light, dark, and runtime themes. Define each theme as a set of CSS variables; keep derived relationships in TS so contrast tests stay meaningful.

For NativeWind v4, expose theme values through Tailwind config and runtime CSS variables (`vars()`). For v5, use `@theme` plus `VariableContextProvider`; exclude runtime-overridden variables from compiler inlining via `inlineVariables.exclude`.

### 2. Build the theme provider

- Wrap the app once with a theme provider that maps the active theme to CSS variables.
- Keep theme switching out of hot component paths. CSS variables handle color updates; avoid subscribing large trees to a global theme object.
- Use `styled()` / `cssInterop` / small wrappers only for third-party props that cannot take `className` (icon color, `tintColor`, `trackColor`, bottom-sheet style props).
- Never generate arbitrary class names at runtime (`bg-[${color}]`). For measured geometry, drag/scroll transforms, and animation values, use inline `style` or Reanimated.

### 3. Port primitives, not screens

Copy the primitive layer from `packages/app/src/components/ui/` and rewrite each style block from `StyleSheet.create((theme) => ...)` to canonical class strings plus variants.

Keep the public API semantic:

```tsx
<Button variant="outline" size="sm" leftIcon={Icon}>Save</Button>
<Field label="Name" error={error} />
<PressHighlight onPress={...} />
```

Do not let screens assemble buttons, inputs, status pills, or modals from raw `Pressable`/`Text`/`View` classes. Tailwind classes in screens are for layout and spacing only; semantic surfaces stay inside `components/ui/`.

Rules to carry over from Paseo's `docs/design.md`:

- A pressable styled like a button is wrong; use `Button`.
- A hand-styled input is wrong; use `Field` / `FormTextInput` / `SearchField`.
- A hand-styled section header is wrong; use the section primitive.
- A hand-rolled modal, confirmation, dropdown, status pill, or loading indicator is wrong; use the primitive.
- A primitive used three or more places is part of the system; a one-off is a screen.
- Button variants have one job each; at most one filled `accent` CTA per surface.
- Destructive color appears only after user intent, usually in `confirmDialog`.
- Disabled state is opacity only, never a different color.
- State changes must not move layout; reserve space for loaded states.

### 4. Implement the pointer/touch density gate

Do not express sizing through scattered responsive classes or `Platform.OS` checks.

- Implement one hook/provider that resolves `touch` vs `pointer` from compact layout and `(pointer: coarse)`, matching Paseo's `control-sizing` model.
- Touch controls use 44pt hit regions; pointer controls use compact sizes (for example 32px default, 28px small).
- Expose the size as a prop or variant inside primitives, so callers write `<Button>` and never pick sizes from a breakpoint.
- Buttons, inputs, dropdown triggers, and segmented controls must share the same size contract so one row lines up.

### 5. Own layout, safe areas, keyboard, and overlays centrally

- Use one compact/wide layout provider with `md = 600` as the visual boundary. The small case is designed; the large case adds chrome.
- Keep safe-area insets, keyboard translation, and viewport state in one provider. Do not mix JS layout state with Tailwind breakpoints for geometry.
- Reuse two navigation shapes: list + detail (settings/projects) and workspace shell (tabs collapse on compact, panes split on wide).
- Keep Paseo's overlay rules: web portals use a shared overlay root; native uses the right Modal/Portal choice based on hit testing and IME; focus scopes are registered centrally; layered overlays carry relative layer ownership.
- On compact, focused tasks are bottom sheets; on wide they are centered cards over a backdrop. The same content component renders in both.

### 6. Split behavior by platform file, not by look

Use `.web.tsx`, `.native.tsx`, `.android.tsx`, and optionally `.gpui.tsx` beside shared components when behavior differs:

- web overlay portals, z-index, DOM focus/keyboard;
- Android ripple, hit-test bounds, modal window behavior;
- iOS keyboard motion and safe areas;
- native terminal/diff/editor renderers.

Use NativeWind `web:`/`native:`/`ios:`/`android:` variants only for small, purely visual differences. Never fork a whole screen to make one platform look different.

### 7. Enforce the system with lint and review

Add checks that make drift expensive:

- Ban raw `Pressable`, `Touchable*`, `TextInput`, `Modal`, and `ActivityIndicator` imports outside `components/ui/`.
- Ban hardcoded hex colors outside the theme/tokens and the documented identity-color table.
- Ban spacing values outside the scale; ban a second breakpoint/density convention.
- Add contrast tests for built-in and representative custom themes.
- Keep a short `docs/design.md` that owns hierarchy, button variants, borders, density, alignment, responsiveness, states, and copy voice.

Do not copy Paseo's Unistyles-specific workarounds (`withUnistyles`, `inlineUnistylesStyle`, `.unistyles_* > *` notes) into a NativeWind project. They document one library's internals, not the design system.

## Paseo to NativeWind Mapping

| Paseo / Unistyles | NativeWind / Tailwind replacement |
| --- | --- |
| `StyleSheet.create((theme) => ...)` | Token-driven class strings and `tailwind-variants` inside primitives |
| `useUnistyles()` | CSS variables / `VariableContextProvider`; keep React theme reads out of hot paths |
| `withUnistyles(Component)` for prop theming | `styled()` / `cssInterop` / tiny wrapper for third-party props |
| `inlineUnistylesStyle({...})` | Inline `style` or Reanimated for dynamic geometry and transforms |
| Unistyles breakpoint objects on native | Tailwind responsive classes for presentation; layout/insets from the shell provider |
| Themed `ScrollView.contentContainerStyle` | Keep a wrapper `View` for themed background; keep third-party scroller layout theme-free |
| `.web` / `.native` / `.android` files | Same platform-file pattern; NativeWind variants only for small visual deltas |
| `theme.ts`, derived colors, contrast tests | Keep TS tokens as source; generate CSS variables/Tailwind theme; keep contrast tests |

## Direct Copy Checklist

Copy and adapt these Paseo paths first:

- `docs/design.md` — principles, hierarchy, buttons, borders, pickers, density, alignment, responsiveness, copy, states.
- `docs/floating-panels.md` — overlay, portal, hit-test, keyboard, and layer traps.
- `packages/app/src/styles/theme.ts`, `derive-colors.ts`, `theme-contrast.test.ts` — tokens and contrast.
- `packages/app/src/components/ui/` — semantic primitives and their tests.
- `packages/app/src/components/headers/` and `styles/settings.ts` — shared chrome and row layout.
- `packages/app/src/styles/density.ts`, `components/ui/control-geometry.ts`, `control-sizing.ts`, `control-size.tsx` — sizing gate.
- `packages/app/src/shell-layout/` — compact/wide, viewport, safe-area ownership.
- `packages/app/src/components/adaptive-modal-sheet.tsx` — modal/sheet presentation contract.
- `packages/desktop/` — only if you need the Electron wrapper pattern; keep the web build as the UI.

Adapt, do not blindly copy:

- Product names, copy, icons, screenshots, brand assets.
- Paseo-specific routes, daemon protocol, plugin surfaces, and native services.
- Unistyles-specific implementation details.
- Any third-party code whose license differs from Apache-2.0.

## Verification

Before declaring the design system usable:

- Render the same core surfaces on compact and wide layouts: settings list/detail, workspace/chat, modal/sheet, composer, empty state, error state.
- Test pointer and touch sizing independently (desktop pointer, phone touch, tablet touch with sidebar docked).
- Test light/dark and at least one runtime custom theme; confirm colors update without stale native values.
- Test Android touch hit areas, web overlay stacking, keyboard movement, safe areas, and focus restoration.
- Run the contrast tests and primitive unit/browser tests.
- Confirm lint fails on raw `Pressable`/`TextInput`/`Modal` outside `components/ui/` and on hardcoded palette hexes.
- Check that no screen branches on `Platform.OS` or breakpoint for visual identity.
