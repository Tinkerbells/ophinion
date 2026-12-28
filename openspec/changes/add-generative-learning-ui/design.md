# Design

## Context

[Agent-led learning](../refactor-agent-led-learning/design.md) defines a durable question and an answer continuation. Existing tutor presentations have individual plain text fields. [MarkdownRenderer](../../../docs/markdown-renderer.md) already handles streaming, math, code, diagrams, accessible copy and safe destinations. The plugin host registers actual components; a model is not a trusted plugin.

## Goals / Non-Goals

Compose a message, not an arbitrary screen. Keep the payload provider-independent, testable and readable on clients missing a widget. Avoid two rendering engines, a second exercise state machine and execution of model JavaScript. The [exercise policy](../add-adaptive-exercises/design.md) supplies answer criteria; the host controls all privileged decisions.

## Decisions

### One authoring boundary

Extend the existing authorized presentation call with a versioned document argument. Offer a literal JSX-like fragment as the model-facing notation, not arbitrary JSX in the assistant text stream. Parse on the daemon using a closed grammar of registered element names, quoted literal attributes and escaped text; no imports, expressions, spreads, event handlers, raw HTML, script evaluation, custom styles, remote modules or dynamic destinations. Do not repair malformed input into executable actions. Reject unknown attributes, conflicting IDs, invalid child shapes, missing labels and duplicate submission targets. Return a bounded error through the normal tool loop; repairs consume the existing budget.

Example presentation body (the solution is not a component):

```jsx
<Exercise>
  <Markdown>Which term grows more slowly?</Markdown>
  <Choice>
    <Option id="linear">$n$</Option>
    <Option id="log">$\log n$</Option>
  </Choice>
  <Submit />
</Exercise>
```

Normalize once to an ordered typed tree. Start with 32 KiB of UTF-8 per document, 64 nodes, depth 6, 2–8 distinct options and at most one response group. Apply stricter existing provider, message, value and transport caps first; reject rather than truncate a binding. The daemon issues stable occurrence and block IDs from the committed message identity and path, freezes option order and maps local option names to opaque display IDs. Do not expose semantic keys, hidden hints, private criteria, raw tool arguments or original authoring text in client projections. Store released content separately from private grading data. A submission carries only the expected revision, known field values and stable operation identity. Revalidate each event on the daemon; never dispatch tool names from markup.

### Small catalog, explicit discovery

Bundle Markdown, Exercise, Choice, MultiChoice, Option, Input, Answer, Hint, Reveal, Submit and Continue. Input and Answer target the shared composer with different limits, never a second text editor. Submit resolves one interaction, not a rating; Continue requests progression subject to current state. Help only requests phase-authorized content. The host renders graph review and rating controls outside the generated tree. Initial specialist examples: Ordering, Matching and CodeTrace with inert data. Additional skills such as Plot, Timeline or equation steps use the same registration path, not permanent prompt text.

Use versioned, owner-qualified plugin registrations with schemas, disposal, compatibility, accessible fallback and approved event types. Reserve built-ins. Offer scoped ui.search and ui.describe tools only under explicitly extended grants. Return at most five matches and one bounded description with example, never the entire catalog in the prompt. Recheck at discovery, staging, publication and interaction. Extend the existing exact tutor allowlist and harness isolation probes only for newly approved routes; fail closed for legacy grants and unsupported harnesses. Catalog selection never installs or downloads code.

### Rendering and recovery

Use the existing streaming stabilizer for provisional Markdown only. Keep partial tool payloads off client streams; atomically publish the validated tree with the turn. Render normalized Markdown leaves with the shared untrusted-content policy, including LaTeX and inert code. Prefer React Native components over a browser frame for consistent keyboard support, theming and sizing. Reuse Stack, Text, PressHighlight, Button, StatusBadge and Alert with surface1, foreground, foregroundMuted, borderFocus, accent and statusWarning. Honor provider density, radio-group keyboard semantics and non-drag ordering controls. Bound long lines inside code or formula blocks. Never announce hidden content or reset focus on a streamed sibling update.

MobX keeps unsubmitted state window-local by daemon, session, occurrence and revision. Restore submitted values from the chat subscription. A missing widget falls back to safe prompt text and supported manual resolution, never an approximate grade. A fork has no live IDs. Revoked material stays unavailable even in fallback text, copy and replay.

## Risks / Trade-offs

- A compact grammar loses unrestricted layouts → use registered domain components, not a second general language. Reserve code for the separately isolated demonstration change.
- Prompt or packet growth → measure serialized documents, definitions and replay pages against existing limits. At one maximum document per attempt, 100 attempts add about 3.1 MiB/day before other messages and indexes; page by bytes as well as count.
- Unarchived tutor limits → keep discovery read-only and distinct from tutor grants. Reconcile the chat-learning-tools delta before sync; printed markup remains inert.

## Migration Plan

Land after the text continuation contract. Version the protocol and chat content reader before enabling writers. Keep existing tutor records readable without parsing historical text. Verify mixed-client fallback and rejection of incompatible peers. Disable generation independently of history; roll back the reader only with matching pre-migration stores.
