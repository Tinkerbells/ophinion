# Tasks

## 1. Recovery fixtures and scenarios

- [x] 1.1 After runtime and durability changes, build isolated loopback fixtures, subprocess barriers and bounded cleanup.
- [x] 1.2 Overlap matching and conflicting requests; drop the acknowledgement and restart before and after durable commit. Assert one effect and one position.
- [x] 1.3 Exercise reconnect with a late reply, malformed responses, queued overlays and client disposal through the transport boundary.
- [x] 1.4 Fail launch and completion storage writes, recover a full queue with active work and restart during backoff. Assert provider call counts and visible states.
- [x] 1.5 Restore a backup on a clean root and rehearse failed migration rollback with the previous format. Compare cutoff, replay evidence and cursors.

- [x] 1.6 Exercise post-restart same-id replay with graph and plan subscriptions; repeat MobX dispose, route disconnect, queue retention and harness shutdown with a child that ignores graceful termination. Assert no residual listeners, timers, tracked statuses beyond retention or live children.

## 2. Verification

- [x] 2.1 Run the integration files repeatedly in isolation and under normal CI discovery; verify deterministic outcomes and no leaked processes or timers.
- [x] 2.2 Run the affected Vitest files and `pnpm run ci`; record results before marking the change complete.

## Verification results

- Three consecutive isolated runs passed: 96 tests in six files per run. Real subprocess checks covered both commit boundaries, forced termination, reaping and resource release. Clean restore recovered journal position 3 and sync position 2 from snapshot position 1.
- Regression checks passed: 39 tests in 15 files. `pnpm run ci` passed with 1,132 tests in 108 files and 15 OpenSpec items.
