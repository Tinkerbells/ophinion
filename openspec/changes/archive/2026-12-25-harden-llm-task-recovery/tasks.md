# Tasks

## 1. Implementation

- [x] 1.1 Confirm the add-llm-gateway baseline is synced before merging its delta. Extend records and schemas with retry eligibility and test legacy migration and rollback.
- [x] 1.2 Serialize task saves and publish confirmed states only. Pause admission and expose storage errors through gateway projections.
- [x] 1.3 Reconcile interrupted saves and permission waits before resuming; never repeat uncertain tool effects.
- [x] 1.4 Page recovery into available slots, restore delayed work and enforce deadlines, timer limits and attempt counts.

## 2. Verification

- [x] 2.1 Inject launch and completion save failures, then restore storage and compare visible and persisted states.
- [x] 2.2 Exercise full ready capacity plus running and delayed tasks, expired work, restart during backoff and cancellation using the queue clock.
- [x] 2.3 Run the affected Vitest files and `pnpm run ci`; record results before marking the change complete.

## Verification results

Daemon LLM tests passed (408 tests), including storage degradation, migration, permission replay, admission and shutdown. Gateway, queue, runtime and client integration checks passed (106 tests). `pnpm run ci` passed (933 tests).
