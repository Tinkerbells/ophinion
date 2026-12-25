# Design

## Context

`packages/ui` already owns runtime themes, density, adaptive overlays and shell primitives. The transcript currently caps content at 495 units while the composer fills the pane. The app shell model keys drafts and model choices by session ID; a null ID currently prevents drafting. See [proposal](proposal.md) for the learning workflow.

## Goals / Non-Goals

**Goals:** Make the first question and subsequent replies use the same controls. Keep the reading position stable as panes change. Give core and plugin surfaces the same visual defaults.

**Non-Goals:** No new session backend, persistence, goal inference, tabs, exercises, tool controls or platform-specific visual trees. Do not imply that local sessions are saved.

## Decisions

### Adapt source inside one component library

Copy and adapt [Paseo](https://github.com/getpaseo/paseo) component source for the workspace frame, sidebar and rows, transcript, composer and model picker. Reuse existing ports where available. Preserve component structure, layout and interaction behavior rather than recreating the screenshot from scratch. Replace agent-specific data and actions with Ophinion session state and shell slots.

Use [React Native Reusables](https://reactnativereusables.com/) as the default source for general-purpose controls such as buttons, inputs, labels, switches, selects and menus. Adapt only the components needed by the workspace inside `packages/ui`, behind APIs such as `Button`, `Field` and `SearchField`. Retain `PressHighlight`, `PressRow` and `AdaptiveModalSheet` for feedback, hit targets and overlay behavior. Do not generate a second registry.

For both sources, record the upstream path and revision, preserve applicable Apache-2.0 and MIT notices, mark modifications and review third-party licenses separately. Exclude brand assets.

Rewrite styles from both sources with NativeWind 4 and Tailwind 3 using Ophinion semantic tokens. Do not import Unistyles, Paseo stylesheets or either source's theme defaults. Use `class-variance-authority` (CVA) for static, discoverable variant and size classes inside primitives, replacing parallel class maps. Keep runtime colors in the theme provider and geometry in the layout provider. Screens consume semantic props only. Platform files handle keyboard, focus and measurement differences, not appearance.

### Map the neutral reference by meaning

Use the selected [Minimal Neutral](https://tweakcn.com/themes/cmho4nr9l000h04l1gu419ckw) theme for both light and dark defaults across all ports. Define values once in typed tokens and expose them through existing runtime variables, including overlay roots. Preserve system resolution and paper overrides.

| Role                      | Light                 | Dark                  |
| ------------------------- | --------------------- | --------------------- |
| `surface0` / `foreground` | `#ffffff` / `#0a0a0a` | `#0a0a0a` / `#fafafa` |
| `sidebar`                 | `#fafafa`             | `#171717`             |
| `accent` / `onAccent`     | `#171717` / `#fafafa` | `#e5e5e5` / `#171717` |
| `border`                  | `#e5e5e5`             | `#282828`             |

Map reference primary to `accent`, not reference accent. Derive `accentSoft`, `messageUser`, `composer`, `composerBorder`, `sidebarHover`, `sidebarSelected`, `interactionPressed` and `borderFocus` per theme. Reserve geometry for focus so rows never move. Keep selection visible on hover, reduce disabled emphasis without changing hue and pair status color with text or an icon. Adjust muted text and focus contrast against actual adjacent surfaces.

Target 14/20 interface labels and title, 16/24 prose and composer, 12/16 metadata. Use the same font stack across scripts with Cyrillic coverage. Use radius 8 for rows and controls, 16 for bubbles and composer.

### Allocate space to the conversation first

Keep the 600-unit compact boundary independent of input density. Prefer a 320-unit sidebar with a 200-unit minimum and reserve 400 units for the workspace. Prefer a 320-unit context pane with a 240-unit minimum and leave at least 360 units for the conversation. If both panes cannot dock within these limits, open context in the shared overlay. Compact mode shows one pane. Use a 36-unit pointer header and a 56-unit compact header with 8 units of additional spacing. Allow the header to grow for touch targets and text scaling. Preserve 28/32-unit pointer controls and at least 44-unit touch targets.

Keep search and creation above scrolling groups and destinations below. Derive groups only from available goal metadata, otherwise use Recent. Store expansion separately from filtered results so clearing search restores it. Expose active and busy states independently.

Give `SessionWorkspace` one centered width rule: the lesser of 860 and the remaining pane width after gutters. Apply it to transcript content and the bottom composer, not the scroll viewport. Keep readable prose measures inside that column. Give learner turns a neutral bubble and explanations the canvas; keep author names accessible. Track proximity to the bottom before updates. Follow new content only when already near the end; otherwise preserve the visible message and offset through reflow.

### Separate home from unresolved session routes

Keep a transient home draft and pending selection in the app-local MobX shell model above route mounts. A missing or loading session link is not home. Reuse catalog availability and reasoning validation without changing defaults. Configuration navigation must not clear input.

On valid submit, synchronously guard against reentry, create one local session, transfer text and choice, activate it and use the existing send path once. Route changes reflect that selection and never trigger sending. Retry targets the same session. Retain failed text separately if the learner has already typed another draft. Keep explicit sidebar creation independent of home submission.

### Keep one composer boundary

Use a multiline field with a programmatic label and no inner frame. Grow to a cap based on available keyboard-safe height, then scroll input internally. Keep a bottom toolbar with the model picker, supported reasoning only and one fixed action slot. Wrap or shorten labels before hiding actions. Replace Send with Stop while busy, keep editing enabled and guard keyboard submission too. Show one configuration reason and action when blocked. Present the picker through the shared adaptive overlay and restore focus on dismissal.

## Risks / Trade-offs

- Shared defaults affect Reading, Models and plugin controls. Exercise those consumers in StoryLite and the app before accepting the change.
- Native keyboards and web text measurement differ. Check multiline input, focus restoration and scroll anchoring on both; browser emulation alone cannot verify native behavior.
- `shared-interface` is pending in `add-ui-design-system`. Merge that baseline before syncing this additive delta. No data migration is needed; reverting the UI and shell changes together restores the previous presentation.
