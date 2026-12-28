# Proposal

## Why

The [agent-led lesson](../../../docs/direction.md#agent-led-learning-in-chat) should ask the learner to reason, not to operate a tutor. Today the learner can need Teach, Begin and Assess for a single question.

## What Changes

- Replace the permanent study panel, intent switch and tutor command bar with one conversation, a contextual reply target and inline decisions. Preserve direct manual access and shortcuts.
- Let the tutor propose a graph from the goal, teach from eligible work, ask a question and continue from its submitted answer. Keep generation consent, graph review and explicit ratings separate.
- Release provider capacity while waiting, restore the question after interruption and preserve manual completion if the agent goes away.
- **BREAKING**: replace client-selected tutor modes with conversation and bound response semantics; upgrade incompatible peers together.

## Capabilities

### New Capabilities

- `agent-led-learning`: conversational instruction, learner decisions and manual continuity.

### Modified Capabilities

- `llm-chat`: durable learner input requests and authorized continuation across tasks.
- `workspace-shell`: contextual composition and reachable transcript actions.

## Impact

Builds on add-chat-first-learning and add-ai-tutor. Affects tutor policy, gateway adapters, chat persistence, protocol, app and shared UI. No general tool access, silent graph writes, exercise bank, arbitrary generated controls or new scheduler.
