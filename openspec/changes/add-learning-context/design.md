# Design

## Context

Applied program events contain a program name, digest and declared concepts. LearningPlanItem has a position and reason but no program membership. The program document is an upsert, not a separate graph. The [exercise bank](../add-adaptive-exercises/design.md) and [tutor](../add-ai-tutor/design.md) need the same selection and citation rules.

## Goals / Non-Goals

Keep global evidence, scheduling and prerequisite checks authoritative. Filter session work without duplicating graphs. Give source providers a revocable, bounded contribution path; do not make a document viewer or crawler.

## Decisions

### Focus and membership

Project immutable program membership from accepted program events, keyed by program identity and applied revision, retaining digest and declared concept identities. Rebuild through journal replay and snapshot upgrade; never infer membership from a global export, current topic or title. A no-op with no membership record must not fabricate a new revision. Distinguish removal and later reuse of a concept identifier by its creation boundary. Missing provenance offers an explicit concept set instead. Use stable ids for shared concepts, not fuzzy title matching.

Persist the session goal separately from a discriminated focus: global, program revision, explicit set, topic or concept. Use a dynamic topic match and pinned sets and program revisions. Offer newer revisions with a membership diff. Validate selection on open and action. Never replace a live step; offer resume, finish or skip. A new session defaults to global unless an explicit selection is made. Fork preserves the selected scope as of the cutoff subject to current access.

### Plan selection and presentation

Compute eligibility from the global in-memory graph at one daemon clock instant, then select matching candidates, apply review-only or temporary exclusions, interleave by topic within existing priority buckets and finally bound the page. Reuse the same planner for global and scoped views. Count eligible work before paging, surface external blockers separately, and never count one concept twice in a summary. Recompute on accepted changes, focus switch, a due-time boundary or explicit refresh. Subscribe only to the current scope, using versioned cursors; reset on scope changes or gaps. Never filter a truncated client plan or send the full graph to a model.

Use the shell context slot, reusing graph selection, Text, PressRow, Button, StatusBadge, Alert and AdaptiveModalSheet with surface1, foregroundMuted, borderFocus, accent and statusWarning. Provide accessible text equivalents for graph edges, scope and counts. Use the same content docked or overlaid via the layout provider, restoring focus to the opener. The tutor gets the same bounded, phase-safe projection as the visible step, not a second store.

### Conversation first

Feed [agent-led turns](../refactor-agent-led-learning/design.md), [learning messages](../add-generative-learning-ui/design.md) and the optional pane from one projection keyed by scope revision and evaluation time. Use the existing bounded plan, progress and concept reads rather than adding unrestricted graph tools. Return the plan leader and up to two eligible alternatives, with the reason and any outside prerequisite separately. Before starting a choice, compare the pinned identity against the current focus and eligibility. Reject a stale choice with a refreshed explanation, not a silent substitution. A request to change focus yields an inline preview; only a learner action changes membership or applies a graph revision.

Use a short in-message summary with the same native primitives and tokens as the pane. Count confirmed attempts today using the daemon's local day and each receipt once, including repeats. Show mastered distinct concepts against identifiable membership separately, with gaps and due counts. Unknown coverage is not zero. Do not extrapolate a completion date from an activity count; when no supported estimate exists report it unavailable. A learner can ask why an item is due, inspect a citation and continue without opening a panel or losing the pending reply. In a concealed test omit solution-bearing titles, prerequisites, passages and historical examples from help; offer procedural guidance instead.

### Materials as authorized data

Register pasted text, document extraction and web intake through typed source contributions. Use the existing granted page reader and network limits for web pages. Bound input bytes, pages, output and duration before processing; reject unsupported or unreadable files. Process untrusted material as data, not instructions. Separate retrieval consent from consent to send reviewed passages to a provider. Redact secrets and remove host paths. Do not retain local attachment payloads as chat messages.

Store an approved excerpt as a versioned local source record, with origin, digest, page or range, session links and access revision. Use references rather than copying source text into provider history. Bind each citation to a verified locator in the exact approved excerpt; distinguish a quotation, paraphrase and generated addition. Pass selected text through the existing material generation source and attach provenance outside the program document. A citation never confirms a graph edit.

Recheck access on read, context construction, execution, publication and reconnect. Detach removes one session link; revoke invalidates all links, purges stored excerpt bodies and cached projections, cancels pending consumption and rejects late results. Retain tombstones for unavailable citations. Exclude revoked source-linked material from future model context, including history, question and program projections. Do not rewrite accepted evidence or promise erasure of previously transmitted text.

Bind the source access revision to each derived message block, private criterion, bank or one-off item, submitted response continuation and dependent artifact. Do not embed excerpt bodies in replayable fallback text. Recheck before rendering, copy and retry; invalidate live controls on detach in that session and on global revocation everywhere. Preserve independent learner-authored work and existing receipts. A blocked item can be dismissed or replaced with unrelated, authorized work only by explicit choice.

## Risks / Trade-offs

- An older snapshot lacks membership → rebuild from retained events or mark unavailable, never substitute the whole graph.
- Large scope fan-out → measure scoped selection and due updates at the documented 5,000 concepts and 1–3 clients before adding indexes beyond the in-memory projection.
- Concurrent revocation → fence by access revision, fail closed and retain manual study with unrelated questions.

## Migration Plan

Land after authoring, tutoring and exercise revision support. Back up stores, default existing sessions to global and migrate only verifiable source links. Publish fresh projection epochs on rebuild. Disable source plugins without losing evidence. On rollback restore a compatible store pair and recheck revocations before any source is accessible.
