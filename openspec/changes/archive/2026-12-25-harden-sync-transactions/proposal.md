# Proposal

## Why

Overlapping retries can both commit before a result exists. A malformed reply or client disposal can strand pending work.

See [Direction — Client and synchronization](../../../docs/direction.md) and [System design — Reliability and recovery](../../../docs/system-design.md#7-reliability-and-recovery).

## What Changes

- Keep accepted changes visible until confirmed by authoritative state and reset retry delays between transactions.

- Coalesce retries across routes and reject conflicting identities.
- Bound invalid-response recovery, isolate reconnects, release overlays and simplify FIFO completion.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `client-daemon-sync`: Concurrent replay and client transaction lifecycle.

## Impact

Daemon sync handlers, client registry integration and runtime callers. Land before durable commits; excludes offline queues and disk persistence.
