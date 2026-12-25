# Tasks

## 1. Implementation

- [x] 1.1 Share pending reservations and bounded completed outcomes across daemon transaction routes. Migrate one-shot callers and exports.
- [x] 1.2 Cover matching and conflicting concurrent deliveries, pending limits, reordered ids, eviction and cleanup in request and integration tests.
- [x] 1.3 Scope client identity to a session and invalidate stale sends, failures and timers on disconnect.
- [x] 1.4 Validate correlation and malformed replies, bound retries and reconcile unknown outcomes before advancing the FIFO.
- [x] 1.5 Replace ring rebuilding with head removal and drain all pending handles on disposal without dispatch.

- [x] 1.6 Retain predicate-free overlays through authoritative catch-up and reset per-head backoff. Replace the immediate-drop assertion in `overlays.test.ts`; test delayed acknowledgement, stale pages, live-before-read ordering and consecutive retries in registry and transaction tests.

## 2. Verification

- [x] 2.1 Exercise fresh sessions, reconnect races, mismatched and missing statuses, disposal with stacked overlays and subsequent FIFO progress in client sync tests.
- [x] 2.2 Run the affected Vitest files and `pnpm run ci`; record results before marking the change complete.

## Verification results

Daemon request, integration, runtime and learning tests passed (80 tests). Client and real transport tests passed (88 tests), including cross-partition retirement and reconnect. `pnpm run ci` passed.
