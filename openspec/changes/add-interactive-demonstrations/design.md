# Design

## Context

The [message catalog](../add-generative-learning-ui/design.md) covers most interactions. A new simulation can require behavior no installed widget expresses. The [scope exception](../../../docs/direction.md#v1-scope) covers only optional generated illustrations. A trusted installed plugin, the existing Mermaid renderer and untrusted model code have different privileges. Never run model code in any of those trusted contexts.

## Goals / Non-Goals

Support an inline illustration such as a JavaScript event loop visualized from a synthetic trace, not a program that accepts or evaluates a learner's JavaScript. No grading, general editor, external packages, video, remote assets, network or host access. No assumption that React Compiler is an isolation mechanism.

## Decisions

### Separate artifact and launch

Prefer a native trace or diagram. Under a distinct demonstration permission, accept a bounded artifact proposal with title, purpose, equivalent Markdown explanation, synthetic example data, source dependencies and immutable revision. Keep executable bytes separate from the public transcript; fetch only for an explicitly authorized launch of that revision. Reject inappropriate phases, excessive input, secrets, external dependencies and incomplete output. Never pass private keys, drafts, submitted snippets or ambient conversation into the instance. Use the existing source access fences from add-learning-context at generation, publication, read and launch, and dispose on revocation or loss of the live authorization channel. Historical text and forks cannot issue launch capabilities.

### Isolate behavior, not just layout

Use a disposable execution compartment with a bundled, versioned runtime. Transform a restricted React-style module inside the compartment, never through application eval or an online compiler. Treat transformation as untrusted work too. A generated module may advance a local simulation and emit bounded visual state; it has no host objects, direct DOM, dynamic imports, timers outside the host clock or unrestricted JavaScript globals. Draw only validated scene primitives in a trusted viewer, not arbitrary event handlers or app forms. Use a metered guest interpreter with hard memory and instruction limits rather than relying on message timeouts in the same event loop.

On web and Electron, use a dedicated opaque-origin sandboxed frame with restrictive content policy, a killable worker and no same-origin access, navigation, popup, storage, downloads, networking, preload or desktop bridge. Native uses a separately isolated WebView host with a bundled local viewer, denied device and navigation permissions and no general application bridge. A frame or WebView alone is insufficient: require the same metered compartment and host termination tests. Platforms without verified isolation, packaging permission or termination support render only the alternative. Do not copy the existing diagram sandbox as proof of this stronger guarantee.

### Narrow channel and lifecycle

One live instance per visible lesson. Start with a 64 KiB artifact limit, 16 MiB guest heap, 50 ms guest work per interaction and 60 seconds of inactivity. Enforce caps outside guest control. Bind messages to a fresh per-launch channel and revision, check sender, sequence, allowed shape, size and rate. Accept only bounded scene updates and lifecycle status, never generic commands, URLs or rich executable payloads. Parent-owned controls send step, back, reset and stop. Tear down the worker, frame, bridge and temporary data on close, backgrounding, route change, permission loss, malformed output or timeout. Drop all late traffic. No automatic replay, restart or paid regeneration.

Render through the same Stack, MarkdownRenderer, Button, Alert and Text primitives with surface1, foreground, borderFocus, accent and statusWarning. Keep a visible host boundary, accessible description, external stop and static reading path. Respect reduced motion, keyboard navigation, provider density and central compact layout. A new launch starts from the initial state.

## Risks / Trade-offs

- Incomplete isolation or app distribution restrictions → gate each client independently on security review and runtime verification. A launch failure must not fall through to a less restricted renderer.
- Guest output may mislead → keep an explicit illustration label and independent explanation. No host confirmation control lives inside the guest.
- Increased bundle and storage costs → load the local viewer on demand, cap artifacts and measure startup, teardown, repeated launches and retained memory before enabling execution.

## Migration Plan

Land last, after native messages, exercise phases and source revocation. Default existing grants to no demonstration execution. Deploy readable projections first and enable each execution host only after its isolation checks. Support disabling execution independently and invalidating open instances. Retain the readable alternative after disable; use matched pre-migration stores for binary rollback.
