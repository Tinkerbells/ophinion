# Design

## Context

The handler caches only finished replies (4096 by default); handleSyncTransaction creates a fresh handler. The client resets numbering to one, and TransactionRing.remove rebuilds its slots on each completion.

## Goals / Non-Goals

**Goals:** One owner per transaction, bounded waiting and independent overlay rollback.

**Non-Goals:** No persistent offline queue or generic collection library.

## Decisions

For `OptimisticOverlayStore`, absence of a predicate is not evidence of settlement. Stamp the commit, request catch-up and wait for an authoritative response initiated after acceptance and caught up through the acknowledged position. Ignore stale and partial pages. On head completion cancel and reset its retry policy before dispatching its successor.

1. Use a daemon-scoped coordinator shared across routes. Validate and authorize each delivery, then synchronously check or reserve client/id before awaiting commit. Bind route, canonical arguments, intent and base cursor, excluding request correlation. Share the pending promise, rewrap replies per request, cap waiters and identities, and release reservations on all exits. Do not serialize unrelated writes behind a global request lock.

2. Retire the one-shot helper and migrate exports and callers together. Keep completed replies bounded; fall through to durable receipts for persistent domains. For ephemeral domains reject expired identities using a bounded session window with explicit retirement, not a highest-seen counter that rejects reordered partitions.

3. Generate a fresh client identity per transaction session, not per connection. Capture a send generation, invalidate it on disconnect and guard success, failure and timers. Validate response shape and correlation. After one same-id retry of malformed replies, report unknown outcome, roll back and require authoritative catch-up before advancing; fail waiting callers explicitly if catch-up is refused.

4. Use head-only FIFO removal, independent rollback handles and a disposal drain that never sends. Keep daemon and client queues separate because cancellation differs.

## Risks / Trade-offs

Late responses → invalidate generations before draining. Retiring the helper affects direct imports → migrate workspace consumers in the same change.
