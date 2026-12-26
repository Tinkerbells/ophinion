# Proposal

## Why

Chat currently renders assistant and learner messages as raw text, so Markdown from models appears with literal `**`, backticks and list markers. The archived workspace-shell work deliberately excluded a Markdown renderer, and the streaming chat change reserved a closed-block split for when one arrives. Learners read explanations as the primary study material, so formatted prose, lists, code, tables, math and links are part of the learning loop described in [UI direction](../../../docs/direction.md#ui-direction) and [Client and synchronization](../../../docs/direction.md#client-and-synchronization).

Paseo v0.22.4 already ships a complete cross-platform Markdown stack (its `react-native-enriched-markdown` fork, md4c parser, streaming stabilization, math, code fences and selection copy) under Apache-2.0, and the design-system skill requires copying Paseo first and adapting second. Copying that approach avoids inventing a second renderer architecture.

## What Changes

- Vendor Paseo's private fork of `react-native-enriched-markdown` as a private workspace package: C++ md4c parser on iOS and Android, the Emscripten `md4c.js` build on web, native block renderers, math, task lists, admonitions, tables and selection behavior. The GPUI/Rust desktop engine is not copied because Ophinion's desktop host is an Electron wrapper around the web build.
- Port Paseo's web code-highlighting package (`@getpaseo/highlight` → Ophinion private highlight package) and `HighlightedCodeBlock` for fenced code blocks, alongside native tree-sitter highlighting for the configured language set. Mermaid fences render as diagrams through the built-in fence renderer and fall back to code when unavailable; code blocks and block quotes expose a copy control.
- Add one shared `MarkdownRenderer` primitive in `@ophinion/ui` that maps Paseo's renderer contract onto Ophinion tokens, themes, typography, spacing, density, compact/wide layout and shared copy/link/image seams instead of Unistyles. Chat uses it for learner messages, assistant answers and reasoning; any later Markdown-bearing surface (study materials, document preview, session plans, plugin panels) uses the same primitive.
- Copy Paseo's streaming contract: `streaming.ts` parses completed lines, seals closed head parts (around 2000 characters) and leaves only the tail growing; `streaming-stabilize.ts` closes unfinished inline constructs and withholds incomplete block prefixes (code fences, links, images, tables, math, HTML comments and tags, headings, list markers, block quotes and admonitions) so a stream never flashes broken syntax. Completion renders the full document through the same path as history.
- Copy the source-adaptation rules, link resolution, destination policies (`host` for trusted workspace content, `https` for untrusted/external content), image acquisition and caching, link menus, math (KaTeX on web, RaTeX on native with raw fallback), selection copy and web rich clipboard behavior, and parser-preload readiness.
- Document the adapted renderer in `docs/markdown-renderer.md`, update `docs/design.md`, and record all copied Paseo and Software Mansion enriched-markdown files, revisions and licenses in `THIRD_PARTY_NOTICES.md`.

Out of scope: product surfaces Ophinion does not have in v1 (pull-request panes, changelog sheets, file-preview panels, GPUI desktop windows), the GPUI/Rust desktop engine and Paseo desktop shell, Paseo/Unistyles styling and state models, Paseo branding or assets, plugin-host APIs for registering Markdown fence renderers, Markdown editing, Mermaid authoring/editing, code execution from rendered blocks, offline font/asset packaging, and native device verification where no native target is available.

## Capabilities

### New Capabilities

- `markdown-rendering`: shared Markdown presentation behavior across surfaces — supported syntax, streaming stability, links and images, code/math/diagram fences, selection and copy, accessibility, appearance and density, parser readiness, security and performance bounds.

### Modified Capabilities

- `llm-chat`: transcript rendering of learner and assistant Markdown, streaming answers rendered as stable Markdown, reasoning kept separate, and copy semantics for rendered replies.

## Impact

Affects `packages/ui` (new Markdown primitive and styles), a new private native/Markdown engine workspace package, a new private highlight package, `apps/app` dependencies and Expo/Metro configuration, chat transcript and streaming bindings, browser/unit/UI tests, `docs/design.md`, a new `docs/markdown-renderer.md`, and `THIRD_PARTY_NOTICES.md`. Native iOS/Android builds gain autolinked native modules and vendored grammar/math assets; web and Electron use the WASM parser and browser renderers. Existing persisted chat and sync contracts are unchanged. Native build and device verification is required where tooling exists; CI currently covers web, unit and browser checks only.
