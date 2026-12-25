# Design

## Context

Current duplicate tests await the first reply. Queue recovery tests use spare capacity. Neither proves crash consistency across real components.

## Goals / Non-Goals

**Goals:** Make recovery guarantees reproducible at component boundaries.

**Non-Goals:** No production fault flags, live providers or performance suite.

## Decisions

Extend `runtime.integration.test.ts`: the current duplicate precedes a graceful restart. Interrupt after append but before reply, reopen the data directory and resend the same identity. Compare both projections and attempt count. Use deterministic ownership counts rather than process RSS to check repeated subscription, cancellation and shutdown cycles.

1. Use isolated temporary data roots and a loopback runtime with a real client. Coordinate subprocess exits with explicit barriers around durable writes and acknowledgement, not sleeps. Compare journal entries, public snapshots and acknowledged positions after reopening.

2. Use injected clocks, deterministic provider responses and controlled storage failures for queue cases. Count launches and visible transitions. Keep tests independent of gateway internals so extraction can land separately.

3. Restore backup fixtures into empty roots and compare the last backed-up transaction with the first excluded one. Record restore duration and recovered cutoff, without timing assertions. Run in existing Vitest discovery and clean up sockets, processes, timers and roots even on failure.

## Risks / Trade-offs

Flaky scheduling → drive barriers explicitly with bounded watchdogs and include the last completed phase in failures.
