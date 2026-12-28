# Proposal

## Why

In [agent-led learning](../../../docs/direction.md#agent-led-learning-in-chat), a tutor must be able to pose a fresh problem without showing the solution to its learner for approval first. Repeating the same definition tests memory for wording rather than transfer.

## What Changes

- Save manual, sourced and generated items with provenance, revision and eligibility checks. Prefer usable existing material before spending a generation budget.
- Deliver a checked one-off question in the current conversation under generation consent. Require separate review only for reuse in the bank.
- Use native message interactions for recall, explanation, code prediction, single or multiple choice and ordering. Provide immediate practice explanations and defer test verdicts until submission.
- Move from a worked solution through a scaffold to an independent variant. Give feedback on reasoning steps without multiplying attempts.

## Capabilities

### New Capabilities

- `exercise-bank`: creation, validation, versioning, selection and reuse.
- `adaptive-exercises`: exercise interactions, fading, variation and evidence boundaries.

### Modified Capabilities

- `learning-core`: preserve exercise provenance and distinguish response format from learning mode.

## Impact

Builds on refactor-agent-led-learning and add-generative-learning-ui. Extends daemon question storage, tutor policy, chat history and evidence. Out of scope: running exercise code, arbitrary UI handlers, autonomous mastery changes, new spacing formulas, XP penalties, mandatory timers and a separate quiz screen.
