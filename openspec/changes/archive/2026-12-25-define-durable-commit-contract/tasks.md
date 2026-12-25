# Tasks

## 1. Implementation

- [x] 1.1 Integrate the shared sync coordinator with an atomic journal writer and indexed receipts for accepted and refused outcomes.
- [x] 1.2 Recover global positions, rebuild projections and publish before acknowledgement. Resolve ambiguous writes by receipt.
- [x] 1.3 Preserve replay evidence across compaction, cache eviction and session retirement.
- [x] 1.4 Implement consistent backup export, clean restore, cursor reset, version checks and pre-migration snapshots. Document upgrade and rollback steps.

- [x] 1.5 Pass full transaction identity through `LearningCore.register`, persist receipts with graph and attempt events, migrate v1 fixtures and test interrupted upgrade. Replace fallback-head acknowledgement with position recovery; extend `core.test.ts` to assert graph and plan convergence after a failed publish.

## 2. Verification

- [x] 2.1 Test interruption on both sides of commit, post-commit publication failure, conflicting replay after restart and out-of-order ids.
- [x] 2.2 Verify snapshot plus tail restore, duplicate outcomes, unsupported versions and rollback. Measure receipt size and recovery time on a bounded fixture.
- [x] 2.3 Run the affected Vitest files and `pnpm run ci`; record results before marking the change complete.

## Verification results

- Learning, sync, runtime and client transaction tests: 221 passed across 12 files.
- The 100-record fixture averaged 390 bytes per journal entry including its receipt. Restore took 1.7 ms and initialization took 1.1 ms in the measured run.
- The first CI run timed out waiting for a gateway permission request. The unchanged gateway file passed in isolation (26 tests), then `pnpm run ci` passed (992 tests, 15 OpenSpec items).
