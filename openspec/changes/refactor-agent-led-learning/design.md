# Design

## Context

[Chat-first study](../add-chat-first-learning/design.md) owns the active step, drafts and receipts. [AI tutor](../add-ai-tutor/design.md) stages one effect on a successful terminal chat commit. Today TutorService selects instructions from seven client intents. SessionRoute mounts a separate study panel and ComposerTutorRow even when a question is already in the transcript. At 320 × 450 the transcript can have zero height.

## Goals / Non-Goals

Let the agent decide how to teach while the daemon decides which actions are legal. Deliver the complete text-question journey before adding the [widget catalog](../add-generative-learning-ui/design.md). Do not build a parallel orchestrator, require a particular provider or replace the scheduler.

## Decisions

### Conversation policy, not mode routing

Replace client-selected tutoring verbs with authorized conversation, targeted answer submission and explicit learner decisions. Keep ordinary tool-free chat independent. Prepare a bounded view of the current goal, active question, allowed help, recent submitted reasoning, confirmed gaps and ranked plan. Never forward a raw transcript, hidden references or unsent selections. Choose instruction by the reason and phase, not a keyword classifier. Plain prose cannot create a step. Side discussion keeps the pending question; a request for help records actual assistance. If intent is unclear, discuss or clarify rather than grading.

Retain the six scoped tutor tools. Use plan, progress, concept and active-step reads for eligibility; extend presentation to ask a bound text question or offer a goal or prerequisite revision. Use the existing separately approved generation, review token and serialized graph writer for new or changed programs. Do not expose graph mutation or evidence tools. Extend assessment proposals to authorized answer continuations only. Require fresh consent for expanded permissions or paid answer sharing, never infer it from a legacy grant. Keep direct Next and manual submission provider-free.

### Persist the question, not a suspended process

Use the existing SQLite chat transaction and active StudyService step. Store a versioned interaction with daemon identity, session, originating turn and tool call, step and concept incarnation, prompt and answer revisions, route fingerprint, authorization scope and resolution. A unique live request per session pins the step. On a committed tutor question open the answer phase directly; manual explanation still allows Begin. A side reply cannot create another live step. Cancelled or failed tasks discard staging. On fork project frozen history, never a continuation claim.

Treat the learner response as a logical tool result, not a long-lived RPC. For a provider supporting a terminal input request, end the successful turn on the validated request, preserving the call identity for a later matched result. Reject mixed terminal calls. A harness that owns its loop gets a bounded staged acknowledgement and must settle successfully; later pass the same logical result as scoped context in a fresh authorized task. Never hold an MCP endpoint, bearer, deadline or model slot across human think time. Never manufacture an unmatched tool message. Unsupported isolation disables tutoring, not manual learning.

Accept a submitted revision and its continuation intent atomically. Use a stable operation ID and compare the expected revision under the chat writer; a repeated ID with different content conflicts. Reconcile the intent with the durable gateway task before any new admission. One active inference per session. On contention preserve the draft and offer retry after sync. Key a revision to a new result, supersede prior feedback and fence late effects at commit. A known undispatched intent may dispatch once under current grants and budget; uncertain external delivery requires explicit retry. Revoke cancels pending dispatch. Keep grading failures separate from answer acceptance. Use existing step receipts for the only evidence write.

### Transcript first

Render one question in the assistant entry with a reply anchor, not a duplicate manual card. Use MarkdownRenderer, Button, PressRow, Text, Alert and AdaptiveModalSheet with surface1, foreground, foregroundMuted, borderFocus, accent and statusWarning. The MobX view model owns window-local drafts per daemon, session, target and purpose. A free-text question offers a named submit action and a quiet clarification action returning to the same draft. No second editor. Collapse secondary manual actions into a named menu. Replace the acceptance row during correction and restore focus on cancel. Let the transcript scroll; constrain composer growth through the layout provider, moving secondary content into the transcript before it crowds out the question. Target at least 120 logical pixels of transcript at the two short test sizes.

## Risks / Trade-offs

- Unintended grading or spend → show what submission sends, keep a local alternative, test explicit consent loss and count calls against the four-request baseline.
- Long-running side chat → serialize inference, not human interaction; retain submitted history when a retry is declined.
- Unarchived prerequisites → sync the chat persistence, chat-first and tutor deltas in dependency order before syncing these additions. Contextual submission preserves explicit intent; no requirement for manual access is removed.

## Migration Plan

Upgrade incompatible protocol peers together and back up the shared database. Preserve historical tutor effects as readable records; never synthesize pending provider calls from text or old steps. Resume legacy work manually or via a fresh authorized request. Remove mode-based dispatch and permanent bars together, migrating acceptance tests to the new interaction rather than keeping two AI paths. Roll back using the matched binary and pre-upgrade stores.
