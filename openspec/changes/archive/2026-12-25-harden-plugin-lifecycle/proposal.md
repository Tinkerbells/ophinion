# Proposal

## Why

Activation timeout retires contributions but gives cooperative plugins no notification to stop work before a cleanup function is returned.

See [Direction: Plugin-first](../../../docs/direction.md).

## What Changes

- Notify server plugins when their activation lifetime ends.
- Keep cancellation local to one activation, including timeout and reload.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `plugin-contract`: Cooperative retirement of trusted server activations.

## Impact

Additive SDK and host change independent of learning and LLM work. Excludes sandboxing, forced execution interruption and client plugin loading.
