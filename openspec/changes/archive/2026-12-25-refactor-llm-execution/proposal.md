# Proposal

## Why

The gateway coordinates attempts, provider loops and process cleanup in one class, making lifecycle changes difficult to isolate.

See [Direction — v1 scope](../../../docs/direction.md) and [System design — Reliability and recovery](../../../docs/system-design.md#7-reliability-and-recovery).

## What Changes

- Separate attempt ownership, model execution and harness execution behind the existing gateway.
- Preserve all observable behavior and existing provider contracts.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None.

## Impact

After harden-llm-task-recovery. Internal daemon refactor only; excludes API, storage and policy changes.
