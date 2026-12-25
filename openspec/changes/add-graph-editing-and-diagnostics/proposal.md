# Proposal

## Why

The provider-free trainer can create one concept and run recall practice, but learners cannot curate a concept graph, link prerequisites, or place out of material they already know. [`docs/direction.md`](../../../docs/direction.md#invariant-one-learning-loop) requires manual graph editing and diagnostics placement in v1 so the loop works with all plugins disabled.

## What Changes

- Share one explicit, session-only learning connection across Practice, Graph and Placement so connecting once makes the graph and plan available to every learning destination.
- Add a Graph destination that lists concepts grouped by topic and supports creating, editing and removing concepts plus prerequisite links, with authoritative validation, conflict explanations and live updates.
- Add a Placement destination that runs self-assessed diagnostic attempts on existing concepts, so correct placements master known material while partial or incorrect placements schedule re-explanation.
- Reuse the existing learning graph, attempts transactions and projections; no daemon or protocol change is required.

Out of scope: generated programs or questions, material and textbook import, automatic grading, bulk graph import, graph history or undo, vector search, offline writes, persistent credential storage, client plugin loading and native-only verification on unavailable targets.

## Capabilities

### New Capabilities

- `manual-graph-editing`: Connected, provider-free browsing, creation, editing, prerequisite linking and removal of concepts through the daemon's learning graph.
- `placement-diagnostics`: Connected, provider-free diagnostic placement self-assessment that updates mastery and the daily plan from recorded evidence.

### Modified Capabilities

None.

## Impact

Affects the Expo app shell and routes, the learning connection provider and Practice integration, new Graph and Placement models and screens, unit and browser tests, and `docs/design.md`. No daemon, protocol, plugin contract, client sync or user-journal migration change.
