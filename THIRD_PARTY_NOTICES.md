# Third-Party Notices

## Paseo

This repository contains source code adapted from Paseo:

- Project: Paseo
- Source: https://github.com/getpaseo/paseo
- Version: 0.22.4
- Commit: `24017c51a4a9371c662b3b7636b79ee22b87f4ef`
- License: Apache License, Version 2.0
- Upstream copyright: Copyright (c) 2025-present Mohamed Boudra

Adapted locations:

- `apps/desktop/src/app-scheme.ts` (privileged app scheme, SPA fallback and path checks adapted from `packages/desktop/src/app-scheme.ts`)
- `apps/desktop/src/app-scheme.test.ts` (scheme handler test cases adapted from `packages/desktop/src/app-scheme.test.ts`)
- `apps/desktop/src/main.ts` (window security defaults, navigation guards, single-instance handling, app lifecycle and menu structure adapted from `packages/desktop/src/main.ts`)
- `apps/desktop/src/preload.ts` (narrow `contextBridge` invoke/event pattern adapted from `packages/desktop/src/preload.ts`)
- `apps/desktop/src/preload-sandbox.test.ts` (preload sandbox import guard adapted from `packages/desktop/src/preload-sandbox.test.ts`)
- `apps/desktop/src/menu.ts` (application menu structure adapted from `packages/desktop/src/features/menu.ts`)
- `apps/desktop/src/show-when-ready.ts` (hidden-window reveal adapted from `packages/desktop/src/window/show-when-ready.ts`)
- `apps/desktop/src/window-state.ts` (saved geometry clamped to work areas adapted from `packages/desktop/src/settings/window-state.ts`)
- `apps/desktop/src/window-state.test.ts` (window-state store and clamp cases adapted from `packages/desktop/src/settings/window-state.test.ts`)
- `apps/desktop/src/daemon/daemon-control.ts` (daemon paths and authenticated stop flow with forced fallback adapted from `packages/desktop/src/daemon/runtime-paths.ts` and stop flow)
- `apps/desktop/src/daemon/daemon-launcher.ts` (Electron-as-Node daemon launch arguments and paths adapted from `packages/desktop/src/daemon/node-entrypoint-launcher.ts` and `runtime-paths.ts`)
- `apps/desktop/src/daemon/daemon-manager.ts` (daemon discovery, attach, start and replacement decisions with captured instance ownership adapted from `packages/desktop/src/daemon/daemon-manager.ts`)
- `apps/desktop/src/local-transport.ts` (main-process local socket session forwarding adapted from `packages/desktop/src/daemon/local-transport.ts`)
- `apps/desktop/src/node-entrypoint-runner.ts` (Electron-as-Node entrypoint runner adapted from `packages/desktop/src/daemon/node-entrypoint-runner.ts`)
- `apps/desktop/src/daemon/quit-lifecycle.ts` (single-pass quit and signal routing adapted from `packages/desktop/src/daemon/quit-lifecycle.ts`)
- `apps/desktop/electron-builder.yml` (packaging structure reduced to the Ophinion desktop host adapted from `packages/desktop/electron-builder.yml`)
- `packages/protocol/src/sync/` (descriptors, schemas and tests adapted from `packages/protocol/src/sync/`)
- `packages/daemon/src/sync/` (versioned collection, memory collection, sync handler and tests adapted from `packages/server/src/server/sync/`)
- `packages/daemon/src/llm/task-content.ts` (leading-plus-trailing task content coalescer and flush/release lifecycle adapted from `packages/server/src/server/agent/agent-stream-coalescer.ts`)
- `packages/client/src/sync/` (registry, reducers, persistence, optimistic overlays and tests adapted from `packages/client/src/sync/`)
- `packages/client/src/sync/persistent-persistence.ts` (versioned bounded index, oldest-first byte eviction, serialized writes and corrupt-record recovery adapted from `packages/app/src/data/provider-snapshot-cache.ts`)
- `packages/client/src/llm/provider-catalog.ts` (stale/freshness classification and coalesced refresh orchestration adapted from `packages/app/src/hooks/use-providers-snapshot.ts`, `packages/app/src/data/providers-snapshot.ts` and `packages/app/src/data/provider-snapshot-cache.ts`)
- `packages/ui/src/tokens/` and `theme/` (semantic color roles and contrast from `packages/app/src/styles/`)
- `packages/ui/src/environment/` (sizing and viewport policies from `packages/app/src/components/ui/control-sizing.ts`, `components/ui/control-size.tsx`, `styles/density.ts` and `packages/app/src/shell-layout/`)
- `packages/ui/src/components/ui/` (control, field and presentation contracts from `packages/app/src/components/ui/`, `packages/app/src/components/adaptive-modal-sheet.tsx`, `packages/app/src/lib/overlay-root.ts` and `packages/app/src/components/ui/floating-panel-portal.tsx`)
- `packages/ui/src/components/ui/controls/` (button, press highlight, field, search field, row and segmented control contracts adapted from `packages/app/src/components/ui/button.tsx`, `press-highlight.tsx`, `form-field.tsx`, `search-field.tsx`, `press-row.tsx` and `segmented-control.tsx`)
- `packages/ui/src/components/ui/shell/` (shell geometry, region placement and overlay interactions adapted from `packages/app/src/shell-layout/`, `packages/app/src/components/headers/`, `packages/app/src/components/explorer-sidebar-layout.ts`, `packages/app/src/constants/layout.ts`, `packages/app/src/stores/panel-store/state.ts` and `packages/app/src/components/ui/floating-panel-portal.tsx`)
- `packages/ui/src/components/ui/overlays/` (dialog sizing, sheet header, snap points and dismissal behavior adapted from `packages/app/src/components/adaptive-modal-sheet.tsx` and `packages/app/src/components/ui/dialog-fade/`)
- `packages/ui/src/components/ui/shell/sidebar.tsx` and `sidebar-model.ts` (sidebar group headers, section headers, workspace rows and grouping from `packages/app/src/components/sidebar/sidebar-group-header.tsx`, `sidebar-section-header.tsx`, `sidebar-workspace-row-content.tsx`, `sidebar-group-visibility.ts`, `workspaces/internal/sidebar-section.tsx` and `workspaces/internal/projection.ts`)
- `packages/ui/src/components/ui/shell/composer.tsx`, `composer-input.tsx` and `composer-input*.ts` (composer boundary, growing multiline field, keyboard submission, toolbar and presentation contracts adapted from `packages/app/src/composer/index.tsx`, `packages/app/src/composer/input/input.tsx` and `packages/app/src/composer/input/presentation.tsx`)
- `packages/ui/src/components/ui/shell/model-selector.tsx`, `anchored-menu.tsx` and `reasoning-label.ts` (toolbar model and reasoning triggers, picker lists, thinking-option labels, keyboard navigation and focus restoration adapted from `packages/app/src/composer/agent-controls/model-sheet.tsx`, `packages/app/src/composer/agent-controls/control-items.tsx`, `packages/app/src/composer/agent-controls/composer-control.tsx`, `packages/app/src/components/ui/combobox.tsx`, `packages/app/src/components/ui/combobox-trigger.tsx` and `packages/app/src/agent-controls/labels.ts`)
- `packages/ui/src/components/ui/shell/model-selector.tsx`, `anchored-menu.tsx`, `anchored-menu-model.ts` and `model-picker.ts` (provider-grouped searchable model rows, stale/unavailable badges and selected-but-unavailable preservation adapted from `packages/app/src/provider-selection/model-catalog.ts`, `packages/app/src/provider-selection/provider-selection.ts`, `packages/app/src/provider-settings/internal/provider-models.tsx` and `packages/app/src/provider-settings/internal/discovered-models.ts`)
- `packages/ui/src/components/ui/controls/field.tsx`, `row.tsx` and `layout/index.tsx` (numeric/accessory field, description/trailing row and section trailing patterns adapted alongside the existing Paseo form-field, press-row and settings-section contracts from `packages/app/src/components/ui/form-field.tsx`, `press-row.tsx` and `packages/app/src/components/settings/`)
- `apps/app/src/shell/model-settings-screen.tsx` (Models destination list/detail/connection/empty states adapted from `packages/app/src/provider-settings/internal/provider-list.tsx`, `provider-detail-page.tsx`, `provider-detail-sheet.tsx`, `provider-refresh.tsx`, `row-summary.ts` and `provider-notice.tsx`)
- `apps/app/src/shell/model-settings/model-settings-model.ts` (provider status, freshness, model list grouping, metadata-driven draft/validation and curation helpers adapted from `packages/app/src/provider-settings/internal/instance-form-model.ts`, `provider-settings-form.tsx`, `row-summary.ts`, `provider-settings/internal/detail-sections.ts` and `packages/app/src/provider-selection/model-catalog.ts`)
- `apps/app/src/shell/model-settings/model-settings-model.test.ts` (status/freshness/form helper cases adapted from `packages/app/src/provider-settings/internal/detail-sections.test.ts` and `packages/app/src/provider-selection/model-catalog.test.ts`)
- `apps/app/src/shell/model-settings/provider-form-sheet.tsx` (metadata-driven provider add/edit form, conditional visibility, number bounds and write-only secrets adapted from `packages/app/src/provider-settings/internal/provider-settings-form.tsx`, `add-provider-sheet.tsx`, `instance-form-model.ts`, `draft-text-row.tsx` and `instance-settings.ts`)
- `apps/app/src/shell/model-settings/provider-models-panel.tsx` (model search, last-list behavior during refresh, checked state and manual/hidden curation controls adapted from `packages/app/src/provider-settings/internal/provider-models.tsx`, `discovered-models.ts`, `shown-models.ts`, `use-shown-models.ts` and `provider-refresh.tsx`)
- `apps/app/src/shell/model-settings/provider-detail.tsx` (provider detail header, status/diagnostic sections, controls and removal confirmation adapted from `packages/app/src/provider-settings/internal/provider-detail.tsx`, `provider-detail-page.tsx`, `provider-detail-sheet.tsx`, `provider-notice.tsx` and `provider-refresh.tsx`)
- `apps/app/src/shell/model-settings/model-browser.tsx` (provider-grouped searchable model list adapted from `packages/app/src/provider-selection/model-catalog.ts` and `provider-selection.ts`)
- `apps/app/src/shell/model-settings/default-route-form.tsx` (default provider/model selection and save validation adapted from `packages/app/src/provider-settings/internal/provider-detail.tsx` and `provider-refresh.tsx`)
- `packages/ui/src/components/ui/shell/text-reveal.ts` (paced reveal step, frame cadence, whole-first-sight, grapheme-safe boundary clamping, trailing-cluster withholding and completion snap adapted from `packages/app/src/agent-stream/text-reveal.ts`; markdown parsing and closing-fence withholding removed for the plain-text transcript)
- `packages/ui/src/components/ui/shell/use-revealed-text.ts` (frame-clock reveal binding adapted from `packages/app/src/hooks/use-revealed-text.ts`; reduced-motion and missing-`requestAnimationFrame` whole rendering and segment-prefix resets added)

Every adapted file carries an Apache-2.0 copyright and modification notice. Paseo's
third-party components are not copied into this repository. No Paseo names, logos,
icons, screenshots, marketing assets or brand materials are included. The desktop icons
under `apps/desktop/assets/` are original Ophinion assets generated by
`apps/desktop/scripts/generate-icons.py` and are not derived from Paseo.

The adapted source files use this header (with the appropriate comment syntax for the file
format):

```text
Copyright 2025-present Mohamed Boudra.
Modifications Copyright 2026 Ophinion contributors.
Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
```

## Paseo Markdown renderer (v0.22.4, commit `594c54f07f3c24d1caad5cd17995a02f49293e58`)

Additional Markdown and highlighting sources are adapted from Paseo at commit
`594c54f07f3c24d1caad5cd17995a02f49293e58` under the Apache License, Version 2.0 (the same
notice text and Paseo copyright as above; the new files carry a 594c54f07… modification notice):

- `packages/highlight/` — copied `@paseo/highlight` as private `@ophinion/highlight`, including
  the `@pierre/highlights` WebAssembly engine wrapper, language registry, themes and tests
  (package name, typecheck/test scripts and the internal role theme name adapted; Apache-2.0
  license retained in `packages/highlight/LICENSE`). Uses `@pierre/highlights` 0.7.0
  (Apache-2.0).
- `packages/react-native-enriched-markdown/` — copied Paseo's private fork of Software Mansion's
  `react-native-enriched-markdown`: `src/`, `lib/`, `cpp/` (md4c parser, WASM glue and native
  highlight module), `android/`, `ios/`, `__tests__/`, `postinstall.mjs`, `vendor-grammars.mjs`,
  `vendor-ratex.mjs`, `ratex-version.json`, `LICENSE` and `COPY-ICON-LICENSE`. The GPUI/Rust
  `desktop/` tree and `*.gpui.*` files are omitted; `react-native.config.js` omits the desktop
  platform and `package.json` adds local development type declarations. Paseo modifications are
  Apache-2.0; the underlying package is MIT (see below).
- `packages/ui/src/components/ui/markdown/` — adapted from Paseo's
  `packages/app/src/components/markdown/`, `packages/app/src/utils/` and
  `packages/app/src/assistant-selection-copy/`: `block-scan.ts`, `html.ts`, `math.ts`,
  `source.ts`, `streaming.ts`, `streaming-stabilize.ts`, `occurrence-context.ts`, `link-mode.ts`,
  `image-decoding.ts`, `image-source.ts`, `images.ts`, `parser-ready.ts`, `renderer.tsx`,
  `renderers.tsx`, `renderers.web.tsx`, `styles.ts`, `block-stack.tsx`, `block-copy-button.tsx`,
  `quote-block.web.tsx`, `highlighted-code-block.tsx`, `katex-styles.web.ts`,
  `fence/{code-block,drawing,index,registry,split,*.test}.tsx?`, `fence/mermaid/*` (runtime
  bridge renamed, GPUI host omitted), `link-menu.tsx`, `selection-copy/{markup,content.web,
surface,surface.web,rich-clipboard,rich-clipboard-default-environment,markdown-parser}.tsx?`,
  `utils/{highlight-cache,highlight-engine,markdown-parser,lru-cache}.ts` and their tests/fixtures.
  Ophinion adaptations replace Unistyles/i18n/plugin/forge integration with Ophinion tokens,
  NativeWind/shared primitives, `MarkdownHostProvider`, destination policies, host image
  resolution, plain-vs-rich selection copy, footnote/bracket source adaptation, and the
  Mermaid WebView/iframe runtime.
- `packages/ui/src/components/ui/shell/text-reveal.ts` and `use-revealed-text.ts` — restored
  Paseo commit `594c54f07f3c24d1caad5cd17995a02f49293e58` closing-fence withholding and
  `markdown-parser.ts` behavior on top of the existing Ophinion reveal implementation.
- `apps/app/app/_layout.tsx` calls `preloadMarkdownParser()` and mounts `MarkdownHostProvider`;
  `apps/app/stories/Markdown.stories.tsx` and `browser-tests/storylite-markdown.spec.ts` are
  Ophinion-authored acceptance coverage derived from the design/spec, not Paseo assets.

The adapted Markdown files use the Apache-2.0 header shown above with commit
`594c54f07f3c24d1caad5cd17995a02f49293e58`. No Paseo names, logos, icons, screenshots, marketing
assets or brand materials are included; `packages/highlight`'s upstream repository URL is retained
only as attribution.

### Software Mansion enriched-markdown (MIT)

`packages/react-native-enriched-markdown/` includes a private fork of
[enriched-markdown](https://github.com/software-mansion/enriched-markdown) (npm
`1.2.0-nightly-20261014-766fc0e67`, upstream commit `766fc0e67`) with Paseo's Apache-2.0
modifications. The original `LICENSE` and `COPY-ICON-LICENSE` are retained in that directory.

```text
MIT License

Copyright (c) 2025 Software Mansion

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`COPY-ICON-LICENSE` retains the ISC license notice for Lucide Icons and Contributors (icon assets
used by the upstream library).

### Markdown stack third-party notices

The following packages and bundled assets are used by the copied Markdown engine or rendered by
it; their own license files are retained by their packages or vendored asset directories:

- **KaTeX** 0.16.47 — MIT License; web math renderer and bundled `woff2` fonts
  (`https://github.com/KaTeX/KaTeX`).
- **markdown-it** 10.0.0 — MIT License; used only for selection-copy HTML rendering
  (`https://github.com/markdown-it/markdown-it`).
- **mdast-util-from-markdown** 2.0.3, **mdast-util-gfm-table** 2.0.0,
  **micromark-extension-gfm-table** 2.1.2, **micromark-util-decode-string** 2.0.1 — MIT License
  (`https://github.com/syntax-tree/mdast-util-from-markdown`,
  `https://github.com/syntax-tree/mdast-util-gfm-table`,
  `https://github.com/micromark/micromark-extension-gfm-table`,
  `https://github.com/micromark/micromark-util-decode-string`).
- **Mermaid** 11.16.0 — MIT License (`https://github.com/mermaid-js/mermaid`); its generated
  sandboxed runtime bundle includes DOMPurify (Apache-2.0 / MPL-2.0), lodash-es (MIT), js-yaml
  (MIT), cytoscape (MIT), `@mermaid-js/parser` (MIT) and associated bundled notices embedded in
  `packages/ui/src/components/ui/markdown/fence/mermaid/runtime/html.gen.ts`.
- **htmlparser2** 12.0.0 — MIT License (`https://github.com/fb55/htmlparser2`).
- **Turndown** 7.2.4 and **turndown-plugin-gfm** 1.0.2 — MIT License
  (`https://github.com/mixmark-io/turndown`, `https://github.com/joplin/turndown-plugin-gfm`).
- **react-native-webview** 13.16.1 — MIT License
  (`https://github.com/react-native-webview/react-native-webview`).
- **@pierre/highlights** 0.7.0 — Apache-2.0 (`https://github.com/pierre-js/highlights`), via
  `@ophinion/highlight`.
- **tree-sitter** runtime v0.26.3 and pinned grammars (`tree-sitter-json` 0.24.8,
  `tree-sitter-html` 0.23.2, `tree-sitter-css` 0.23.2,
  `@tree-sitter-grammars/tree-sitter-markdown` 0.3.2,
  `@tree-sitter-grammars/tree-sitter-yaml` 0.7.1, `tree-sitter-go` 0.23.4,
  `tree-sitter-java` 0.23.5, `tree-sitter-javascript` 0.23.1, `tree-sitter-python` 0.23.6,
  `tree-sitter-c` 0.23.5, `tree-sitter-rust` 0.23.2, `tree-sitter-bash` 0.23.3,
  `tree-sitter-typescript` 0.23.2, `tree-sitter-cpp` 0.23.4, `tree-sitter-swift` 0.7.0,
  `tree-sitter-php` 0.24.2, `tree-sitter-ruby` 0.23.1, `tree-sitter-c-sharp` 0.23.1) — MIT
  License; restored at install by `postinstall.mjs` into the gitignored
  `cpp/highlight/vendor/` tree with per-grammar `LICENSE` files.
- **RaTeX** v0.1.14 — MIT License (`https://github.com/erweixin/RaTeX`); XCFramework, Swift
  sources and KaTeX fonts restored at install into the gitignored `ios/vendor/` tree with its
  `LICENSE`.
- **md4c** — MIT License, Copyright (c) 2016-2026 Martin Mitáš (`https://github.com/mity/md4c`);
  parser sources under `cpp/md4c/` and the Emscripten build under `src/web/wasm/`.

## React Native Reusables

This repository contains source code adapted from React Native Reusables:

- Project: React Native Reusables
- Source: https://github.com/founded-labs/react-native-reusables
- Commit: `7df9e76c65c6f866a0865aa2697635c162d3484f`
- License: MIT License
- Upstream copyright: Copyright (c) 2025 Founded Labs

Adapted locations:

- `packages/ui/src/components/ui/controls/button.tsx` (variant and size class conventions adapted from `packages/registry/src/nativewind/components/ui/button.tsx`)
- `packages/ui/src/components/ui/controls/field.tsx` (input and label styling contracts adapted from `packages/registry/src/nativewind/components/ui/input.tsx` and `label.tsx`)
- `packages/ui/src/components/ui/controls/selection*.tsx` (selection option styling adapted from `packages/registry/src/nativewind/components/ui/toggle-group.tsx` and `radio-group.tsx`)
- `packages/ui/src/components/ui/controls/checkbox.tsx`, `switch.tsx`, `toggle-row.tsx` and `toggle-variants.ts` (checkbox and switch state, label, track and shared row conventions adapted from `packages/registry/src/nativewind/components/ui/checkbox.tsx` and `switch.tsx`)

Adapted files carry an MIT copyright and modification notice. No React Native Reusables
names, logos, icons, screenshots, marketing assets or brand materials are included.

The adapted source files include this notice reference:

```text
React Native Reusables portions: Copyright (c) 2025 Founded Labs, MIT License.
```

## T3 Code

The appearance and typography controls adapt [T3 Code](https://github.com/pingdotgg/t3code) (apps/web/src/components/settings/ThemeWireframe.tsx, ThemeSettings.tsx and TypographySettings.tsx) for React Native.

## MIT License (React Native Reusables and T3 Code)

Copyright (c) 2026 T3 Tools Inc.

Copyright (c) 2025 Founded Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Transitions.dev

Check mark sequencing and switch travel feedback in `packages/ui/src/components/ui/controls/checkbox.tsx`, `switch.tsx`, `toggle-row.tsx` and `toggle-variants.ts` adapt recipes from Transitions.dev (https://transitions.dev), Copyright (c) 2026 Jakub Antalik / Transitions.dev, used under the Transitions.dev License (free for personal and commercial use; see https://transitions.dev/terms.html).

## Apache License, Version 2.0

Copyright (c) 2025-present Mohamed Boudra

Portions of this software are licensed as follows:

- Third-party components incorporated into Paseo remain licensed under
  the licenses provided by their respective copyright holders.
- Except for those third-party components, Paseo is licensed under the
  Apache License, Version 2.0, reproduced below.

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

  TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

  1.  Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

  2.  Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

  3.  Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

  4.  Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
      Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
      stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
      that You distribute, all copyright, patent, trademark, and
      attribution notices from the Source form of the Work,
      excluding those notices that do not pertain to any part of
      the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
      distribution, then any Derivative Works that You distribute must
      include a readable copy of the attribution notices contained
      within such NOTICE file, excluding those notices that do not
      pertain to any part of the Derivative Works, in at least one
      of the following places: within a NOTICE text file distributed
      as part of the Derivative Works; within the Source form or
      documentation, if provided along with the Derivative Works; or,
      within a display generated by the Derivative Works, if and
      wherever such third-party notices normally appear. The contents
      of the NOTICE file are for informational purposes only and
      do not modify the License. You may add Your own attribution
      notices within Derivative Works that You distribute, alongside
      or as an addendum to the NOTICE text from the Work, provided
      that such additional attribution notices cannot be construed
      as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

  5.  Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

  6.  Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

  7.  Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

  8.  Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

  9.  Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

  END OF TERMS AND CONDITIONS

  APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

  Copyright [yyyy] [name of copyright owner]

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
