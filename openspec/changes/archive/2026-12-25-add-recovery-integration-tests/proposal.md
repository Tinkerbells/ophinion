# Proposal

## Why

Sequential tests do not establish recovery across process, transport and storage boundaries.

See [Direction — Client and synchronization](../../../docs/direction.md) and [System design — Reliability and recovery](../../../docs/system-design.md#7-reliability-and-recovery).

## What Changes

- Exercise crash windows, overlapping retries, disconnects and storage failures through real component boundaries.
- Rehearse backup restoration and upgrade rollback with isolated fixtures.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None.

## Impact

Use the existing daemon runtime. Cover lost acknowledgements and bounded resource lifetimes after sync, durable commits, task recovery and harden-gateway-accounting. Independent of execution refactoring. Tests only; excludes production features and external provider calls.
