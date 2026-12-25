# Proposal

## Why

A tool continuation or structured repair can start after a limit is reached. The local runtime also drops structured completion logs and can evict listeners for queued tasks.

See [Direction: v1 scope](../../../docs/direction.md).

## What Changes

- Check the full request and current spend before each gateway-controlled provider call.
- Account for reported usage once, preserve live delivery and bound diagnostic state.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `llm-gateway`: Per-call admission, active subscriptions and local operational records.

## Impact

After harden-llm-task-recovery and before refactor-llm-execution. Affects daemon gateway, usage storage and runtime composition. Excludes remote telemetry, provider pricing changes and guarantees about unreported charges.
