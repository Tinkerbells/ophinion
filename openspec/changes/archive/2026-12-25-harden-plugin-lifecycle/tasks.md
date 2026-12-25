# Tasks

## 1. Implementation

- [x] 1.1 Add an activation lifetime signal to the server SDK and update fixtures and compatibility guidance.
- [x] 1.2 Create one controller per activation and retire it before cleanup on all stop and failure paths without changing timeouts.

## 2. Verification

- [x] 2.1 Test late resolution and rejection, disable, reload, removal, failure, host close and independent reactivation in runtime and host tests.
- [x] 2.2 Verify legacy plugins ignoring cancellation retain bounded cleanup and cross-plugin isolation.
- [x] 2.3 Run affected Vitest files and `pnpm run ci`; record results before completion.

## Verification results

- SDK contract, runtime, host and loader tests: 48 passed, including late activation settlement, independent replacement, shutdown and legacy cleanup deadlines.
- `pnpm run ci` passed: 1,018 tests across 86 files and 15 OpenSpec items.
