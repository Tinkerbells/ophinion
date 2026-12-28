# Proposal

## Why

A graph and a recall prompt do not teach an unfamiliar concept. Complete the [explanation, question and feedback loop](../../../docs/direction.md#learning-principles-the-product-must-embody) in conversation using [consented tools](../../../docs/direction.md#plugin-first).

## What Changes

- Turn an ordinary goal into a reviewable program and offer placement or learning after explicit application.
- Explain new material, test recall first on reviews and revisit misconceptions on relearning. Handle clarification, hints, revised answers and interview-style practice in the current step.
- Give the tutor bounded reads and presentation actions. Let it propose an assessment, never apply a program or confirm an attempt.
- Require the complete command-free journey through a later review before releasing the chat-first trainer.

## Capabilities

### New Capabilities

- `ai-tutor`: natural-language entry, teaching, review and learner-controlled assessment.
- `chat-learning-tools`: scoped access, reference protection, turn effects and failure boundaries.

### Modified Capabilities

- `llm-chat`: carry approved tutoring actions alongside streamed conversation without changing ordinary sends.

## Impact

Depends on [chat-first learning](../add-chat-first-learning/proposal.md), program generation, chat persistence and streaming. Reuses the gateway, internal MCP and learning transactions. Affects daemon, client, app and transcript UI. Out of scope: automatic grading writes, broad authoring or host access, persistent exercise bank and new scheduler rules.
