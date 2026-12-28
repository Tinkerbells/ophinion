# Design

## Context

Use the [agent's pending interaction](../refactor-agent-led-learning/design.md) and [native message catalog](../add-generative-learning-ui/design.md). A concept description is not a question bank. Attempt modes remain diagnostic, recall, explain and code_reading. The [Math Academy study sequence](../../../docs/math-academy.md) motivates varying one operation at a time; it does not prescribe a universal streak threshold.

## Goals / Non-Goals

Reuse immutable question revisions and a single step identity. Keep pedagogical sequencing local to the exercise, not in a second mastery model. Keep manual recall and question authoring available independently of plugins.

## Decisions

### Bank and provenance

Add a versioned daemon.db module for question identity, immutable revisions, approval/retirement and source locator. Bind to concept identity and content revision, mode, response format, prompt, expected answer or rubric, origin and permitted usage. Keep solution data separate from prompt projections. Index approved items by concept and mode; store a normalized content fingerprint to reject duplicates. A manual save is explicit approval. Human-reviewed sourced questions keep attribution; generated derivatives cannot claim to be real interview questions. Keep approved revisions immutable; withdrawal overrides delivery even for earlier versions.

Separate delivery from publication. Select eligible unseen approved items first. Under current lesson generation consent and budget, the agent can instead pose a new one-off variant when no suitable match exists. Validate the concept, rubric, key, option distinctness, content limits and source permissions before committing the interaction. Pin a private revision to that occurrence without a bank preview, reuse rights or a second authoring flow. On refusal or exhaustion offer a labeled repeat or manual recall. No always-on generation or full-bank prompts.

Use the existing durable gateway with bounded batch size and one idempotency key per request. A separate save action can promote an inspected revision into the approved bank, never retroactively make it unseen. Stage batch candidates for preview before approval; an interrupted batch cannot supply a task. Track exposure across one-off items, previews and bank revisions. A provider failure never blocks an existing authorized question.

### Exercise contributions and help

Use the shared widget registry, permission checks and cleanup. Mode contributions define educational criteria, not a second UI protocol. Authoring notation is accepted only through validated presentation; render installed native components from the normalized tree. Keep the permitted prompt readable on deactivation with manual resolution or skip.

Store a pinned revision, response format, current reasoning position, submitted subanswers, help level and feedback revision on the durable step. For guided work move from a worked demonstration to an incomplete example and then a distinct independent problem. Check the requested reasoning, not exact phrasing. On difficulty revisit the failed part or request a new explanation. A changed subanswer invalidates later dependent feedback. Examples and guided fragments have no independent attempt. The final confirmation records the actual help on the assessed problem, not an unaided claim for a revealed answer.

Free text uses Composer. Render inert code with the existing Markdown renderer and constrain overflow within the code block. No evaluation, runner tools or shell. Use PressHighlight with radio semantics, Text, Button, StatusBadge and Alert with surface1, borderFocus, accent, foregroundMuted and statusWarning. Keep stable option identities across reloads; use provider density, visible keyboard focus and names independent of color. A choice only changes the selection until the learner submits it.

### Feedback and tests

Check fixed choices, sets and orders against the pinned private key on the daemon without inference. Generated keys are fallible: distinguish a key match from a confirmed rating, allow challenge and exclude disputed revisions from reuse pending review. In practice, show the selected answer and explain the deciding step even on a match. If reasoning is required, collect it before revealing the reasoning being assessed. Resume the tutor with the submitted reasoning and bounded comparison, not a fabricated learner message. Mark feedback on a previously exposed solution as assisted. Vary one condition, then check transfer with less scaffolding. Keep the concrete interview example executable as an acceptance scenario: predict Promise callback order, reject the parallelism explanation, teach queue order, then change registration order without running the snippet.

A test is one durable chat activity with a pinned ordered list of eligible item revisions, one current cursor and individually submitted responses. Announce scope and count before entry. Moving between questions stores only explicitly submitted values; unresolved local drafts stay private. Freeze all responses at final submission and warn about unanswered items first. Before then, allow procedural clarification only; block revealing tools, history and answer-bearing help. Give no live correctness signal. A cancelled test records nothing. After submission, present a read-only summary and review each answered item in order, opening one uniquely bound assessment step at a time. Each explicit confirmation uses the existing receipt path; dismissed and unanswered items grant nothing. Revalidate each item before recording; an invalidated item stays visible as unavailable, without blocking the rest. Never replay a batch as a second set of attempts.

### Evidence boundary

Keep the manual recall invariant: a choice can receive practice feedback, but recording recall also requires a nonblank learner explanation. Collect required reasoning before revealing the solution, including in deferred tests. A diagnostic may omit it. A submitted prediction without required reasoning stays incomplete, not incorrect.

Carry an optional bounded question id, revision, response format and assistance in the confirmed attempt payload, not the solution or a second score. A choice-based recall remains recall; explain and code reading retain their existing modes. The core validates the pinned revision and consumes the same step confirmation identity. Version the journal reader and preserve older records without invented provenance. Replay cannot depend on the bank or plugin installation.

## Risks / Trade-offs

- Repeating a memorized answer → track prior exposure and label repeats. Fingerprints catch exact normalized duplicates, not all semantic duplicates; preview remains necessary.
- Unsafe question output → constrain data, keep code inert and remove all execution tools from exercise tasks.
- A stale item survives a concept edit → recheck content and source revisions at selection and submission; preserve entered work on refusal.

## Migration Plan

After chat-first learning and AI tutor, migrate the bank and learning readers with pre-upgrade backups. Start with an empty bank, no synthesized historical exercises. Enable each contribution after manual continuity, replay, disable and restore tests. Disable generation independently; use matching pre-upgrade stores for binary rollback.
