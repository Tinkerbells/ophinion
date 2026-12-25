# Proposal

## Why

The daemon can schedule practice and record evidence, but the app cannot start a real practice session. [Invariant: one learning loop](../../../docs/direction.md#invariant-one-learning-loop) calls for an answer that changes the next recommendation even without an AI provider.

## What Changes

- Add a Practice destination alongside chat with an explicit, session-only daemon connection.
- Let a learner start an empty graph with a concept and optional reference, then practice from the live daily plan.
- Support recall before revealing the reference, explicit self-assessment, and confirmed progress with a next action.
- Keep chat, its drafts and its unavailable-provider state independent of practice.

Out of scope: generating programs or questions, automatic grading, diagnostic placement, graph editing beyond creation, importing materials, offline writes and persistent credential storage.

## Capabilities

### New Capabilities

- `manual-learning-session`: Connected, provider-free practice from a learner's plan through confirmed evidence and refreshed recommendations.

### Modified Capabilities

None.

## Impact

The Expo app consumes the existing client learning, transport and sync entry points. Browser integration needs a temporary local daemon. No journal migration, new protocol operation, provider dependency or change to the default home route.
