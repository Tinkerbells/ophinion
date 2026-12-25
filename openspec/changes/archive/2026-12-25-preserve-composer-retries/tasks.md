# Tasks

## 1. Implementation

- [x] 1.1 Introduce session draft revisions and atomic failed payload ownership in ShellModel. Update retry, stop and disposal paths.
- [x] 1.2 Keep removal and URL release consistent with ownership. Distinguish retry targets through shared composer controls.

## 2. Verification

- [x] 2.1 Extend model tests for removed or replaced files, only-text and only-file edits, identical next drafts, repeated failure, stop and navigation. Assert the exact submitted pair.
- [x] 2.2 Exercise shared composer failure states in StoryLite with keyboard and pointer on wide layouts and touch on compact layouts. Verify accessible labels, focus, 28/32-unit pointer controls and 44-unit touch targets. Run `pnpm run test:browser`.
- [x] 2.3 Run affected Vitest files and `pnpm run ci`; record results before completion.

## Verification results

Shell model: 32 tests passed. Playwright: 68 tests passed with system Chromium and the existing StoryLite server, including compact touch and wide keyboard and pointer retries. `pnpm run ci` passed.
