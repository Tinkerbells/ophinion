# Spec Delta

## Purpose

Renders learner- and model-authored Markdown consistently across surfaces, including streaming replies, with safe links and images, code and math blocks, selection and copy, accessible controls, and theme-aware layout.

## ADDED Requirements

### Requirement: Shared Markdown presentation

Markdown SHALL render through one shared presentation behavior on every surface that accepts it. Supported inline and block constructs MUST appear formatted, while unsupported or incomplete syntax and genuinely literal content MUST remain readable as written. Empty or whitespace-only input SHALL render no content and no error.

#### Scenario: Assistant explanation renders formatted

- **GIVEN** a reply containing bold text, inline code spans, a numbered heading, nested bullet lists and a paragraph link
- **WHEN** the transcript renders the reply
- **THEN** emphasis, inline code, list structure and the link appear formatted without literal `**` or backtick markers
- **AND** the reply is readable as prose rather than as preformatted text

#### Scenario: Unknown syntax stays readable

- **WHEN** Markdown contains an unrecognized directive, malformed emphasis or a bare unmatched fence marker
- **THEN** the affected text remains visible as literal content
- **AND** no surrounding valid content is dropped

#### Scenario: Literal content stays literal

- **WHEN** a fenced code block or inline code span contains Markdown-looking text
- **THEN** that text appears exactly as written without being parsed as formatting

#### Scenario: Tables, task lists and callouts

- **WHEN** Markdown contains a GFM table, a task list, a GitHub-style alert, an admonition, a footnote and a bare autolink
- **THEN** the table, checked and unchecked task items, callout, footnote reference and autolink render as their intended forms
- **AND** cell contents and task state stay distinguishable without relying on color alone

#### Scenario: Empty input

- **WHEN** a surface receives an empty or whitespace-only document
- **THEN** it renders no content and no error

### Requirement: Stable streaming Markdown

While Markdown grows during streaming, rendered content SHALL update incrementally without inventing text. Closed blocks MUST stay stable, incomplete inline and block constructs MUST NOT flash as broken syntax, and the finished stream MUST match a whole-document render.

#### Scenario: Lists grow line by line

- **WHEN** an assistant reply streams a heading followed by a bullet list one line at a time
- **THEN** the heading and completed items appear formatted while the last line grows
- **AND** completed items do not change shape between updates

#### Scenario: Unclosed code fence

- **WHEN** a reply streams an opening code fence and partial code without the closing fence yet
- **THEN** the partial code renders as an in-progress code block without a broken closing marker or leaked prose
- **AND** when the closing fence arrives the block matches a complete render

#### Scenario: Unfinished inline link

- **WHEN** the tail contains `[label](https://exa` without a closing parenthesis yet
- **THEN** the partial link does not navigate or render as a broken anchor
- **AND** once the destination closes the link becomes interactive with its label intact

#### Scenario: Completed stream matches full document

- **GIVEN** the same Markdown rendered incrementally and rendered whole from history
- **WHEN** streaming completes
- **THEN** the final rendered structure, text and links are identical

#### Scenario: Incomplete block prefixes are withheld

- **WHEN** the streaming tail contains an open code fence, a partial table row, an unclosed display-math delimiter or an unfinished HTML comment or tag
- **THEN** the incomplete construction is withheld or shown as safe literal text until its closing syntax arrives
- **AND** no preceding completed block changes shape

#### Scenario: Sealed blocking syntax stays whole

- **WHEN** a streaming reply contains a document-wide link reference definition, raw HTML block or display math delimiter
- **THEN** the affected syntax and following dependent blocks stay in the growing tail and do not settle early

### Requirement: Safe links, images and embedded content

Links and images SHALL resolve through the hosting surface and its destination policy. Unsafe destinations, raw HTML scripts and handlers MUST NOT execute or read host files, and broken images MUST show alt text. Link menus and attachment previews SHALL remain usable by pointer, touch and keyboard.

#### Scenario: Workspace file link opens the file

- **GIVEN** a trusted workspace surface showing a Markdown link or recognized inline-code path to an existing workspace file
- **WHEN** the learner activates it
- **THEN** the host opens that file target
- **AND** the same URL text appearing in another syntax context resolves independently

#### Scenario: Restricted surface rejects non-https destinations

- **GIVEN** a surface restricted to `https` destinations showing an image with a relative path and a link with a `file:` or `javascript:` destination
- **WHEN** the content renders
- **THEN** the link shows only its label and the image shows only its alt text
- **AND** no host file is read and no navigation is attempted

#### Scenario: Raw HTML cannot execute

- **WHEN** Markdown contains a script tag, an inline event handler or a `javascript:` URL in raw HTML
- **THEN** the active code and handler are removed and the unsafe destination does not run
- **AND** safe surrounding text remains readable

#### Scenario: Broken image keeps its description

- **WHEN** an allowed image destination fails to load
- **THEN** its alt text remains visible in place of the image

#### Scenario: Link menu and image preview

- **WHEN** the learner right-clicks or long-presses a rendered link, or activates an allowed image
- **THEN** a link menu or attachment preview opens without breaking paragraph markup
- **AND** dismissing it returns focus to the originating link or image

### Requirement: Code, math and diagram blocks

Fenced code, math and diagram blocks SHALL render literally or formatted according to their kind, with readable fallback when highlighting, math or diagram rendering is unavailable. Code blocks and block quotes MUST expose their own labeled copy controls that copy the content shown.

#### Scenario: Highlighted code with copy

- **GIVEN** a fenced TypeScript code block in an active appearance
- **WHEN** the learner activates its copy control
- **THEN** the clipboard receives the exact code without the `typescript` label or trailing line breaks
- **AND** the block uses theme-appropriate syntax colors that remain readable

#### Scenario: Unsupported language stays plain

- **WHEN** a code block names a language the surface does not highlight
- **THEN** its source remains readable as plain code in the code font and style

#### Scenario: Math versus currency

- **WHEN** Markdown contains `$x^2$`, `$$\\sum_i x_i$$`, `$PATH` and `$9.99`
- **THEN** the first two render as math and the latter two stay literal text
- **AND** copying a rendered formula restores its source without duplicated hidden markup

#### Scenario: Mermaid fence fallback

- **WHEN** a Mermaid fence is incomplete while streaming or contains invalid diagram syntax
- **THEN** the last valid diagram stays visible while streaming and an invalid or unavailable diagram falls back to a code block

#### Scenario: Block quote copy excludes markers

- **GIVEN** a block quote containing nested Markdown and a nested code block
- **WHEN** the learner activates the quote's copy control
- **THEN** the copied body omits `>` markers and includes the nested Markdown
- **AND** the nested code block keeps its own copy control

#### Scenario: Unavailable math stays readable

- **WHEN** math rendering is unavailable for a document containing inline and display math
- **THEN** the formula source remains readable as text
- **AND** surrounding prose still renders normally

### Requirement: Selection and clipboard semantics

Rendered Markdown SHALL support selection and copy as readable text, with formatted rich copy where the platform allows. Copy MUST omit decoration, list markers, table borders, language labels and hidden duplicate math, and MUST reflect the content currently shown.

#### Scenario: Cross-block selection copy

- **GIVEN** a completed answer with a heading, list and table
- **WHEN** the learner selects across those blocks and copies
- **THEN** plain-text paste contains the readable text with block line breaks and tab-separated cells
- **AND** rich paste keeps headings, list structure and table formatting

#### Scenario: Copy omits hidden math markup

- **WHEN** a learner selects rendered math and pastes it
- **THEN** the pasted content contains the formula once in source form rather than accessible hidden duplicates

#### Scenario: Recognized links in rich paste

- **GIVEN** a reply containing an `https` link and a recognized workspace file path
- **WHEN** the learner copies rendered prose with rich clipboard support
- **THEN** the `https` destination survives as a link in rich paste
- **AND** the workspace path stays readable text without becoming a link in rich paste

#### Scenario: Streaming block copy reads current content

- **GIVEN** a code block or quote that is still growing
- **WHEN** the learner activates its copy control
- **THEN** the clipboard contains the content shown at that moment without decoration or markers

### Requirement: Accessible controls and input methods

Rendered Markdown SHALL expose semantic structure and programmatic labels, and links, copy controls and image targets MUST be operable by keyboard, pointer and touch with visible focus and shared target sizing. Streaming updates MUST NOT announce every chunk, and menus and previews MUST return focus to their opener.

#### Scenario: Keyboard reaches rendered controls

- **WHEN** a learner tabs through a reply containing a link and a code-block copy control
- **THEN** focus visibly reaches each control and Enter or Space activates it
- **AND** the copy control exposes a meaningful label and result state

#### Scenario: Touch target sizing

- **WHEN** the same reply renders on a touch-primary compact surface
- **THEN** copy, link and image targets meet the minimum touch size without overlapping text

#### Scenario: Pointer sizing on a wide surface

- **WHEN** the same reply renders with a fine pointer on a wide surface
- **THEN** copy and link controls use the shared small or default control size
- **AND** focus remains visibly indicated

### Requirement: Theme, density and responsive layout

Markdown SHALL use shared semantic colors, typography, spacing and radii, update in place with appearance changes, and remain readable across compact and wide layouts, enlarged text, touch and pointer input and horizontally scrollable content without page overflow.

#### Scenario: Live appearance change

- **WHEN** the learner switches appearance while a Markdown reply is visible
- **THEN** prose, links, code highlight, table borders, quotes and math update together
- **AND** the text content and scroll position remain intact

#### Scenario: Wide table on a narrow viewport

- **WHEN** a reply contains a table wider than a 360-unit transcript column
- **THEN** the table scrolls horizontally inside its own box
- **AND** the transcript and page do not gain horizontal scrolling

#### Scenario: Split block spacing stays consistent

- **GIVEN** a reply rendered as sealed head parts plus a growing tail
- **WHEN** the reply completes
- **THEN** the gap between the last head block and the first tail block matches the gap between all other blocks

#### Scenario: Compact and wide spacing and reading measure

- **WHEN** the same document renders on a compact and a wide layout
- **THEN** block gaps use the shared compact or wide spacing and reading prose stays within the shared reading measure

#### Scenario: Reduced motion

- **GIVEN** the learner requests reduced motion
- **WHEN** streamed Markdown updates or blocks appear
- **THEN** non-essential reveal motion is disabled while content still updates

### Requirement: Readiness and bounded rendering

Surfaces SHALL preload the Markdown parser or reserve layout before content appears, MUST NOT paint an empty zero-height container on cold load, and MUST keep long streams, large documents and scroll-back responsive. Failed parser assets MUST fall back to readable source text.

#### Scenario: Cold web reload does not collapse the transcript

- **WHEN** the web app reloads directly onto a session containing completed Markdown replies
- **THEN** each reply either renders immediately or reserves its final-height placeholder before content appears
- **AND** the transcript does not jump to the top or report zero-height rows

#### Scenario: Long streamed reply stays responsive

- **GIVEN** a reply that streams dozens of paragraphs and code blocks
- **WHEN** new chunks arrive repeatedly
- **THEN** closed blocks keep their rendering work cached while only the tail updates
- **AND** scrolling back through earlier replies remains usable

#### Scenario: Parser failure keeps content readable

- **WHEN** the web parser cannot initialize
- **THEN** the surface shows the Markdown source as readable text with a safe notice
- **AND** it does not leave an empty message
