# Design

## Context

See [proposal](proposal.md). Practice and Placement already handle pinning, uncertainty and refresh. Home /program deliberately returns a local result. ChatSessionCoordinator currently commits a learner/assistant pair at a terminal turn; chat_sessions.model_id is required and ChatMessageSchema is strict. The learning journal and daemon.db have different durability boundaries.

## Goals / Non-Goals

Keep manual study in the core shell even if all plugins are disabled. Share one step contract with [the tutor](../add-ai-tutor/proposal.md). Do not reinterpret assistant text as UI, synthesize model turns or compute mastery in the shell.

## Decisions

### One action boundary, one composer

Dispatch recognized study intents before model availability checks in both the home and session paths. UI actions, shortcuts and authorized tutor proposals use a daemon learning-session coordinator over existing graph, plan and attempt operations. The tool path can propose, never confirm. Preserve unknown slash handling, local /program semantics and unrelated retry drafts. On successful application offer the same direct actions as home. A bounded recent-session query finds resumable work even beyond the history page.

Use a MobX view model keyed by connection identity, session and step. Answer and Ask have separate draft ownership in Composer, including attachment ownership for chat only. Do not silently classify a question as evidence. Answer submits local study content to the daemon; Ask invokes ordinary conversation. Explicit Next, Reveal and Skip are independent of model availability. Use Text, Button, PressHighlight, StatusBadge, Alert, EmptyState and AdaptiveModalSheet with surface1, foregroundMuted, borderFocus, accent and statusWarning. Keep the existing conversation column; use central layout, insets and controlHeight for touch and pointer, never a second responsive implementation.

### Durable steps rather than serialized UI

Extend the chat schema module. Permit an absent model on a session, not on model turns. Store typed study entries alongside chat_messages using the same per-session sequence allocator, paging and activity clock. A single SQLite transaction creates the session if needed, appends the first entry and claims its step. The first entry supplies a deterministic title when no learner message exists. Normal text turns still commit as pairs. Store an immutable prompt and concept revision, phase, bounded submitted answer revisions, help markers, skip and confirmation links. Append changes and project the latest state at the original card position. Enforce a single active step per session with serialized transitions and a unique active claim. Use operation identities for starts and updates, not just disabled buttons.

Transitions: explaining to awaiting answer; answer to discussion or assessment; revision invalidates stale suggestions; explicit confirmation to completed; skip to skipped. Placement can go directly to assessment. A skip excludes the topic only for this pass; an explicit restart clears that exclusion. Revalidate eligibility at start and confirm against current learning state. Placement uses the diagnostic concept list, not the unlocked-new filter. Review filters eligible reviews before bounding the result. Persist submitted content only. On content change disable stale controls, not the local draft.

### Journal wins after interruption

A client transaction id alone does not deduplicate two clients. Authorize and serialize a step confirmation with its current revision and normalized payload; freeze conflicting edits, skip and deletion while unresolved. Within the learning command queue validate the concept incarnation, eligibility and answer binding. Bind a daemon-issued globally unique step identity to the immutable attempt and original receipt in the same journal commit. Index by step across journal replay and compacted snapshots; identical retries recover the receipt, changed payloads conflict. Do not use the unkeyed local attempt helper as a retry mechanism.

Project the durable receipt into chat, then publish the confirmed card with its learning sync position. Do not advance until graph and plan catch up. Before serving clients reconcile unresolved steps against journal outcomes: repair missing result links, never append on recovery, permit explicit retry only after absence is known. A failed projection is not a rejected attempt. Deletion removes conversation data only. Fork copies a read-only prefix as of its cutoff, not live references to future answers. A learning-only restore never recreates missing chat text.

### Compatibility and live updates

Use a negotiated version of transcript and session resources with a discriminated entry union, bounded pages and separate active-step lookup. Strict existing readers cannot accept new fields. Refuse incompatible pairs before subscription rather than dropping cards. Reuse snapshot/delta gap recovery for entries, session metadata and active step; do not poll. Ordinary provider history excludes study records, private drafts, reasoning and stopped partials.

## Risks / Trade-offs

- Duplicate completion after crash → exercise both sides of the journal commit, acknowledgement loss, replay, compaction and backup restore with two clients.
- Stale subscriptions → isolate by daemon identity and epoch; invalidate cursors on restore. Do not replay a pending write on reconnect.
- Replacing Practice too early → keep existing entry paths until manual parity checks pass, then cut over together and retain only link redirects.

## Migration Plan

Coordinate with the pending add-manual-learning-session, redesign-chat-workspace, add-streaming-chat-replies and add-chat-session-persistence changes before sync. Once their baselines land, reconcile manual-learning-session's independent access with no prior chat or model required, and chat-sessions' first-turn rule with first committed study entry, nullable selection and private drafts. Do not archive contradictory baselines. Amend docs/direction.md to make the session primary and Graph optional; retain plugin-free training.

Back up matching chat and learning stores before forward migrations. Upgrade readers and protocol together, preserving text ordering, turn receipts and legacy attempts. Roll back with the matching pre-upgrade data in a separate directory. Release only with the command-free tutor journey.
