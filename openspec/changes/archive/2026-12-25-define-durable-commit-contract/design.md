# Design

## Context

LearningCore registers graph and attempt commits using only the intent. The current v1 journal lacks request receipts. On projection failure the handler can acknowledge the previous publication head. Extend this journal rather than creating a parallel store.

## Goals / Non-Goals

**Goals:** Recover one authoritative sequence after crashes and upgrades.

**Non-Goals:** No distributed transactions or external side-effect guarantees.

## Decisions

Thread client identity and route through both learning registrations. Extend the existing journal format with versioned receipts, flush before confirmation and preserve the v1 prefix verbatim. Fence sessions from before migration instead of guessing old identities. Reserve the committed position before publication; on partial failure invalidate both projections and resume from rebuilt snapshots, never from an unrelated global head.

1. Use a single local writer and one atomic journal record per accepted mutation containing domain events, session/id, canonical request binding, committed outcome and global position. Persist definitive domain refusals separately from accepted positions. Avoid a separate receipt write that could diverge on crash.

2. Validate and authorize, resolve receipts, commit durably, derive projections, publish deltas, then acknowledge. On uncertain commit reopen and resolve by identity. If projection or delivery fails after commit, rebuild or force cursor recovery rather than undoing history. Restore the shared sequencer before serving traffic.

3. Bound the hot cache and use a disk-backed receipt lookup rebuilt from retained history. Preserve receipts through compaction; reject retired sessions explicitly rather than treating missing proof as fresh work. Never infer duplicates from a high-water mark alone.

4. Export a versioned snapshot and matching journal through a single commit position. Validate import in a fresh directory, rebuild indexes, then switch stores. Snapshot before forward migration; refuse newer formats. Roll back using the prior binary and untouched backup. Require clients to reset stale cursors after restore.

## Risks / Trade-offs

History growth → measure receipt size and restart time against the pilot workload. Disk loss → document the backup cutoff and measure restore duration, without claiming recovery of later writes.
