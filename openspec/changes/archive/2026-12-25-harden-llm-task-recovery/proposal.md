# Proposal

## Why

A failed save can leave a phantom running task. Restart can overflow the ready queue or bypass retry delays.

See [Direction — v1 scope](../../../docs/direction.md) and [System design — Reliability and recovery](../../../docs/system-design.md#7-reliability-and-recovery).

## What Changes

- Publish only confirmed transitions and expose storage degradation.
- Resume accepted work in bounded batches and preserve retry eligibility across restarts.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `llm-gateway`: Storage failures, recovery capacity and retry timing.

## Impact

Extends add-llm-gateway; sync its base spec first. Affects task records, scheduling and gateway projections, not provider protocols or pricing.
