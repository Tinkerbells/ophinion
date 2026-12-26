# Markdown rendering

Use the shared `MarkdownRenderer` from `@ophinion/ui` for every surface that presents Markdown:
chat answers, learner messages, reasoning, study materials, document previews and plugin panels.
Keep source adaptation, presentation and host seams in `packages/ui/src/components/ui/markdown/`.
Consumers pass Markdown text and, when needed, its file location; they do not import the engine
directly.

The engine is the private workspace fork `packages/react-native-enriched-markdown`, built on
`md4c` with native C++ parsing on iOS and Android and the committed Emscripten `md4c.js` WASM
parser on web. Syntax highlighting uses the private `@ophinion/highlight` package (Pierre
highlights on web, the vendored tree-sitter grammars on native). The web/Electron build uses the
browser, not a separate GPUI engine.

Native selection belongs to the library's text view. Keep an assistant message in one logical row
so selection can cross paragraphs, headings, lists and tables. Web uses browser selection over
semantic HTML with a selection-copy surface that serializes readable text and rich HTML. Once the
WASM parser is initialized, the library parses synchronously on the first commit of a mounted row.
Call `preloadMarkdownParser()` from app bootstrap and gate pending surfaces on
`useMarkdownParserReady()` / `useMarkdownParserStatus()` so a cold web load never paints an empty
interim row. On parser initialization failure, render the Markdown source as readable text with an
`Alert` notice.

## Block spacing and typography

Every block is separated by one gap: `spacing[3]` (12) on compact layouts and `spacing[4]` (16)
wider. Inside the library's text, each element style ends with that gap and the trailing block
margin is removed. Views stacked outside the library (Mermaid fences, streaming head parts and the
tail) use the same gap through `MarkdownBlockStack`; do not add block-specific margins.

Paragraphs and headings use `typography` sizes and the interface font preference; code uses the
code font preference and `typography.fontFamily.mono`. Links and selection use `accent`/`accentSoft`.
Quotes use `surface1` with a `borderControl` rule, tables use `border` with `surface0`/`surface1`
zebra rows, and callouts use the semantic status/accent roles. Syntax colors resolve through
`SYNTAX_ROLE_TOKENS` / `syntaxColors()` in `packages/ui/src/tokens/syntax.ts`, so every role is a
contrast-validated semantic color and changes with appearance. Contrast tests cover all tokenized
roles on the code surface for light, dark and paper.

## Links, images and destination policy

Links and images resolve through `MarkdownHostProvider` / `useMarkdownHost()`. The renderer never
reads workspace files or opens URLs directly:

- `openExternalUrl` opens absolute `http(s)` destinations after the renderer's scheme check. The
  default implementation uses `Linking` on native and `window.open(..., 'noopener,noreferrer')` on
  web. Failures show a safe notice.
- `openFileLink` is optional. When absent, recognized workspace file links are styled but inert;
  no host path is read. The callback receives the raw path, normalized path and optional line range.
- `resolveImage` is optional. Only `http(s)`, `blob:` and inline `data:image/` sources load without
  it. Host-relative image paths call the resolver and otherwise show their alt text. Broken images
  keep their alt text, and tapping an allowed image opens the shared `AdaptiveModalSheet` preview.
- Clipboard writers override the shared plain/rich clipboard helpers when a surface needs different
  behavior. The renderer reads the shown content at press time.

`destinations` selects one policy per surface:

- `"host"` (default) is for trusted workspace/chat content: absolute web URLs, optional host file
  links and optional image resolution. Recognized prose paths keep their occurrence context so the
  same URL text in authored Markdown and recognized prose resolves independently.
- `"https"` is for untrusted/external content: only absolute `https://` links and images survive.
  Other destinations become their label or alt text, local path recognition is disabled, and no
  host files are read. The parser can still autolink bare `http`, `www` or email text, so the press
  path checks the destination again.

Right-click on web and long press on native open one link menu per rendered Markdown part through
the shared sheet primitives; the menu offers Open link (or Open file when the host resolver exists)
and Copy link. Raw HTML is normalized by the copied sanitizer: scripts, event handlers, comments
and unsafe URL schemes do not execute; anchors and safe HTML become Markdown formatting. Literal
unresolved reference brackets such as `[redacted]` stay visible as authored. Footnotes are adapted
to superscript references with a numbered definition list because md4c's footnote callbacks are not
built into this fork.

Mermaid code fences use a sandboxed runtime: a CSP-restricted `iframe` on web and a
`react-native-webview` with the same generated runtime HTML on native. External resource constructs
in Mermaid source (`@{...}`, `url(...)`, `@import`, `themeCSS`, non-formatting HTML) are rejected and
the fence falls back to a highlighted code block. While streaming, the last valid diagram remains
visible while the next revision renders; an invalid or unavailable diagram shows its code block.

## Math

`math.ts` accepts `$...$`, `$$...$$`, `\(...\)`, `\[...\]` and closed `math` fences, while excluding
currency (`$9.99`), shell variables (`$PATH`), citations and regexes. Non-math messages skip XML
scanning with a fast character check. Web loads KaTeX lazily only for documents with math, using
`htmlAndMathml` output, bundled woff2 fonts and a 256-entry render cache. Native enables RaTeX via
the `enriched-markdown` block in `apps/app/package.json` and falls back to readable LaTeX source
when unavailable. Selection copy restores the source once and removes hidden `.katex-mathml` and
`annotation` nodes.

## Streaming, source adaptation and reveal

`MarkdownRenderer` owns the streaming boundary, not chat:

- `streaming.ts` splits a growing message into closed head parts sealed around 2000 characters and
  a tail that continues to change. Links definitions, raw HTML and unclosed math stay in the tail.
  Completed head parts keep stable keys and memoized children; completion renders through the same
  path as history.
- `streaming-stabilize.ts` closes unfinished inline constructs and withholds incomplete block
  prefixes (fences, links, images, tables, math, HTML comments/tags, headings, list markers, block
  quotes and admonitions). Partial links use an inert pending destination and stay non-interactive
  until the destination closes; partial brackets remain literal.
- `source.ts` adapts source before md4c: normalizes table delimiters, decodes entity text, converts
  comments/details and `<br>`, masks frontmatter, scans/canonicalizes math, protects code spans and
  fences, escapes unresolved shortcut brackets, and adapts Markdown footnotes.
- `useRevealedText` / `text-reveal.ts` pace only arrived characters (first sight whole, grapheme-safe
  boundaries, reduced motion and environments without `requestAnimationFrame` paint arrivals whole)
  and withhold a partial closing code fence while the block is still open. Completion snaps to the
  full arrived text.

## Selection and copy

Code blocks and plain block quotes expose labeled copy controls (`Copy code`, `Copy quote`) that
read the shown content at press time. Code copy removes the language label and trailing line breaks;
quote copy omits `>` markers and keeps nested code controls. Native code highlighting uses the
vendored tree-sitter grammars; web uses `HighlightedCodeBlock` and rerenders waiting blocks when the
lazy highlight engine resolves.

Selection copy on web intercepts `copy` in `AssistantSelectionCopySurface`:

- Plain text is readable content with block line breaks and tab-separated table cells. It omits
  Markdown markers, list markers, table borders, code fence labels and hidden MathML duplicates.
- Rich HTML preserves headings, lists, tables and links. Only authored `http`/`https` links become
  links in rich HTML; recognized workspace paths stay readable text. `text/plain` is restored from
  math source once and excludes copy-button decoration.

## Accessibility, appearance and density

Links are focusable anchors on web (or inert styled text when the host has no action), image
targets are keyboard activatable through the library, and copy controls use the shared button
primitives with visible focus and `Copied` announcements. Menu and preview sheets restore focus to
their opener. Touch-primary layouts use the shared 44-unit target size; wide pointer controls use
the shared small/default heights. Streaming updates do not use live regions for every chunk.
Markdown colors, fonts, spacing, radii and syntax tokens come from `useTheme()`, `useLayout()` and
the font preference context, so appearance changes update in place.

## Packages, provenance and verification limits

`packages/react-native-enriched-markdown` keeps Paseo's private fork layout (`src/`, `lib/`,
`cpp/`, `android/`, `ios/`, `__tests__/`, `postinstall.mjs`, vendor scripts and licenses). Metro,
Vitest and TypeScript resolve `lib/`; a JavaScript change must update `src/` and the matching
`lib/module` and `lib/typescript` files. The `enriched-markdown` block in `apps/app/package.json`
enables math and native code highlighting, disables video and limits the compiled language list.
`postinstall.mjs` restores pinned tree-sitter grammars and RaTeX assets with checksum verification;
runtime code downloads no assets. `packages/highlight` renames Paseo's highlight package to
`@ophinion/highlight` and generates the Pierre WASM asset during build/test.

Verification in this repository covers Vitest for pure adaptation/streaming/fence/highlight/math
logic and token contrast, web browser tests (StoryLite Markdown stories and LLM streaming
acceptance with a deterministic fake provider) for formatting, tables, task lists, footnotes,
callouts, links, images, selection/copy, math, highlighted code, Mermaid fallback/rendering,
appearance changes, stopped partials and history parity. Native iOS/Android bundles compile
(`pnpm run export:native`), but no emulator/device or Xcode/Android SDK toolchain is available on
this Linux host; native keyboard, touch selection across blocks, RaTeX and Mermaid WebView behavior
remain unverified here.
