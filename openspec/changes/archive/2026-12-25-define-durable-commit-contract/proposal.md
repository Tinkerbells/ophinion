# Proposal

## Why

A lost acknowledgement after a crash can turn a retry into a second journal entry once volatile results disappear.

See [Direction — Client and synchronization](../../../docs/direction.md) and [System design — Reliability and recovery](../../../docs/system-design.md#7-reliability-and-recovery).

## What Changes

- Persist mutation identity, outcome and sync position together with the domain write.
- Recover projections and replay outcomes after restart, eviction and upgrade.

## Capabilities

### New Capabilities

- `durable-commits`: Durable local transaction acceptance and recovery.

### Modified Capabilities

None.

## Impact

Depends on harden-sync-transactions. Extend the existing Learning Core journal and runtime routes in place; exclude learning algorithms, distributed storage and offline sync.
