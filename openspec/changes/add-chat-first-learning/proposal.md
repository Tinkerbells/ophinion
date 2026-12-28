# Proposal

## Why

The [learning loop](../../../docs/direction.md#invariant-one-learning-loop) currently sends learners from program creation to separate screens to record progress. Make the [session workspace](../../../docs/direction.md#application-shell) usable as a trainer even with no provider or plugins.

## What Changes

- **BREAKING**: retire standalone Practice and Placement after parity; route old links to the corresponding in-chat action. Amend the application shell section of the direction accordingly.
- Bring first concept creation, next-up, review, diagnostic selection, feedback and continuation into home and chat. Actions and optional shortcuts share one behavior.
- Answer or ask through the existing composer. Persist one resumable learning step per session, including assistance and submitted answers, never unsent drafts.
- Make confirmation safe across clients and crashes. Keep old conversations readable; negotiate support before sending new record shapes.

## Capabilities

### New Capabilities

- `chat-learning-session`: direct study, active step lifecycle, composer intent, transcript recovery and manual fallback.

### Modified Capabilities

- `workspace-shell`: start, resume and navigate without practice destinations.
- `llm-chat`: distinguish model sends from manual actions.
- `learning-core`: one confirmed outcome per learning step across clients.
- `placement-diagnostics`: run the existing explicit assessment inside a session.
- `manual-graph-editing`: share the learning connection with session actions.
- `desktop-app`: keep the bridge connection when switching between chat and graph.

## Impact

Touches protocol, daemon history and journal integration, client subscriptions, shell, shared UI and browser tests. Reconcile the pending manual-learning and chat persistence changes before archival. Ship with [AI tutor](../add-ai-tutor/proposal.md) as one learner-facing release. Out of scope: model tools, generated exercises, scheduler changes and disconnected writes.
