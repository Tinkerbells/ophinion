# Tasks

## 1. Implementation

- [x] 1.1 Centralize per-dispatch admission for generation, tool continuations, repair, retry, fallback and harness launch. Check full repair messages and reject zero remaining output.
- [x] 1.2 Persist incremental period spend and unknown counts with replay-safe settlement. Migrate retained usage and restore before admitting calls.
- [x] 1.3 Separate subscriptions from history eviction, cap live admission and retire status metadata on completion or pruning.
- [x] 1.4 Connect runtime composition to bounded structured local logging and report queue stalls, storage degradation and recovery.

## 2. Verification

- [x] 2.1 Test exact output exhaustion, full repair input, two concurrent tasks, cancellation, fallback, pruning, restart, cap changes and day rollover with deterministic provider call counts.
- [x] 2.2 Verify queued listeners across history eviction, status retention bounds, default runtime outcome fields, content omission and sink failure isolation.
- [x] 2.3 Run affected Vitest files and `pnpm run ci`; record results before completion.

## Verification results

- Targeted daemon tests: 197 passed across 11 files, including cancellation, interrupted settlement, restart, exact limits, rollover, listener eviction and bounded local logging.
- `pnpm run ci` passed: 1,079 tests across 90 files and 15 OpenSpec items. The gateway test helper now waits for filesystem transitions against a deadline rather than a fixed number of event-loop turns.
