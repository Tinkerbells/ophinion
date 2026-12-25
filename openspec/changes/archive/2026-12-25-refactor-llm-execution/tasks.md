# Tasks

## 1. Implementation

- [x] 1.1 After task recovery changes, characterize gateway event order, usage, timeout, cancellation and permission outcomes with existing adapters.
- [x] 1.2 Extract TaskExecution and centralize attempt finalization without changing gateway exports.
- [x] 1.3 Extract ModelToolLoop with existing tools, budgets and structured output behavior.
- [x] 1.4 Extract HarnessExecution with existing process, workspace and endpoint cleanup. Remove obsolete ownership paths.

## 2. Verification

- [x] 2.1 Compare gateway, harness and provider tests before and after extraction, including late callbacks, shutdown and process escalation.
- [x] 2.2 Run the affected Vitest files and `pnpm run ci`; record results before marking the change complete.

## Verification results

- Gateway, queue and provider tests: 155 baseline, 167 with characterization before extraction, 170 passed after extraction. Cancellation and shutdown now retain termination escalation until child exit; both regressions failed before the fix. The graceful exit case passed before and after.
- `pnpm run ci` passed: 1,018 tests across 86 files and 15 OpenSpec items.
