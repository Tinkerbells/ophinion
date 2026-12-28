# Design

## Context

The [manual step](../add-chat-first-learning/design.md) provides persistence and confirmation. The gateway already has bounded calls, permission requests, audit and a task MCP endpoint. The omp adapter distinguishes coreMcpTools from toolCalling. ProgramGenerationService owns durable generation, caller identity and review; program.graph and program.export return descriptions.

## Goals / Non-Goals

Keep learning policy in the domain service rather than the gateway. A tutor can teach and propose, not write evidence or apply a program. No generic remote UI or new transport.

## Decisions

### Domain actions, not a second agent loop

Register the tutor through the shared plugin contract and scoped core tools. Resolve the real chat session, turn, caller and task from the daemon, never from model-supplied identity. Use strict bounded inputs and projections for learning.get_plan, get_progress, get_concept, get_active_step, present and propose_assessment under the learning namespace. The last two stage a typed effect against a step revision. Progress reports reasons, counts and confirmed gaps, not invented percentages. Use one compact authorized phase projection per turn instead of a chain of discovery calls. On a next request the service selects the authoritative item and issues its prompt, not the model. If the provider emits only prose, offer the real direct action separately.

Intersect the task policy, explicit user grant, provider capabilities and a tutor allowlist at discovery and every invocation. Use the existing provider tool loop or an isolated task MCP catalog for a harness that enforces the same restrictions. For omp check the version probe and actual ability to deny native tools; workspace access alone is not isolation. Never promote no_tools to host access. If isolation is unavailable, retain plain chat plus manual controls. No wildcard core grant, authoring CLI, export, ambient filesystem, shell, browser or owner credential. Revoke at terminal state and on access changes.

### Tutoring and privacy

Select instructions by new, review, relearn or diagnostic. On first exposure explain and work a different example; on review ask first; on difficulty revisit the misconception or offer an unmet prerequisite. Interview requests reuse this one-step progression. Bind hints and alternative explanations to the active step, mark assistance and keep each submitted answer revision. The assessment effect includes outcome, short rationale, misconception and assistance, never a schedule. Present Accept, Change and Dismiss; only the direct authenticated learner action confirms, including diagnostics.

Build provider context from phase-safe fields, not serialized transcript blocks or full graph views. Keep reference and grading material out of concealed phases, including alternate tools, replay and summaries. Exclude prior solution-bearing teaching history from fresh tests. A model may independently infer an answer; never represent its prose as the canonical reference or as proof of progress. Use bounded, redacted errors and existing audit metadata without learner text.

### Atomic turn effects and generation handoff

Stage one validated presentation or assessment per successful turn with a stable action identity. Bind it to the terminal SQLite chat commit and recheck revision and access before activation. Stop retains only permitted partial text; failed or superseded effects cannot activate. If the task log lags, recover the committed turn rather than running tools twice. Preserve the learner's submitted answer when evaluation stops.

For goal creation offer a separate, consented program request. Capture the goal from the first message without assuming saved history. On approval bind the request to its caller, action id, source, route and budget. Queue it through ProgramGenerationService, not a nested synchronous tool waiting on a busy provider slot. Resolve repeated submissions by their original key; subscribe to lifecycle updates and restore by generation id. Show a bounded diff, topics, prerequisites and revision preview. Revalidate the reviewed document and affected graph state under the apply serialization boundary. On drift show a refreshed diff for confirmation. Only an authenticated learner can apply, reject, cancel or request revision; Start and Check my level use the shared step actions after sync.

Render trusted blocks through the shared transcript with Text, Button, StatusBadge, Alert and AdaptiveModalSheet; use surface1, foreground, foregroundMuted, borderFocus, accent and statusWarning through central theme and density providers. Keep program preview separate from the optional graph destination.

## Risks / Trade-offs

- Provider cost and latency → bound continuations, retries and tasks through the gateway and daily ledger. Direct Next needs zero provider calls. Measure the usual 1–3 calls per guided attempt against the system design estimate, not as a guarantee.
- Lost permission or unavailable model → invalidate pending effects, show a safe reason and offer direct study. Never silently reroute to a more privileged model.
- Concurrent grading → compare answer revision at presentation and confirmation; stale feedback cannot affect later work.

## Migration Plan

Land after the manual step contract and existing program generation. Add versioned effects and subscriptions before enabling providers. Keep ordinary chat tools disabled by default. Verify a native tool provider and a restricted MCP harness, including the unsupported path. Release the two changes together. Disable the contribution to roll back tutoring without losing manual study, proposals or evidence; restore paired backups for incompatible downgrades.
