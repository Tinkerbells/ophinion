# Design

## Context

TaskQueue.saveRecord stages local state before TaskStore.save. Recovery fills the ring before pumping; retry timers have no persisted due time. The gateway supplies both storage and projections.

## Goals / Non-Goals

**Goals:** Recover confirmed work without exceeding scheduling bounds.

**Non-Goals:** No promise of exactly-once external provider execution.

## Decisions

1. Serialize transitions per task, persist before publishing, and keep pending writes separate from confirmed reads. On failure pause launches and admission, report task and operation, retain unresolved transitions, and drain writes before reopening. Reconcile ambiguous writes from disk. Retry persistence, not the provider. On restart fail uncertain side effects explicitly and clear stale permission waits.

2. Separate new admission from recovery. Page eligible records in stable order into free slots as workers drain. Track one owner per id across recovery, ready, active and delayed work. Do not expand the ring or discard overflow. Recheck deadlines and attempts at dispatch.

3. Persist an absolute nextAttemptAt with queued retry state. Restore remaining delay on the injected clock, defer excess timers using the recovery backlog and clear eligibility on launch or cancellation. Snapshot before schema migration; legacy records without a due time use existing immediate eligibility. Restore the snapshot with the prior daemon on rollback.

## Risks / Trade-offs

Clock jumps → enforce the original deadline at every launch. Disk outages → surface a bounded diagnostic and keep manual operations independent of the LLM queue.
