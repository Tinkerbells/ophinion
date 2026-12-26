# Tasks

## 1. Compatibility rule

- [x] 1.1 Change the schema compatibility check so refusal depends only on a registered module's stored minimum-reader version exceeding the known migration count; keep malformed-metadata refusal, treat stored versions above known with an acceptable minimum-reader version as current without running migrations, and ignore stored records for unregistered modules. Verify focused tests cover additive newer schema opening and preserving rows, unknown module ignored with its record untouched, breaking refusal, future minimum-reader refusal leaving the file unchanged and malformed metadata refusal.
- [x] 1.2 Update the daemon database test that previously expected a higher stored version to be refused into an additive-newer-schema test (for example an extra additive migration from a newer module definition) and add a case with stored version above known where minimum-reader is within known. Verify `pnpm exec vitest run packages/daemon/src/database/database.test.ts` passes.

## 2. Documentation and integrated verification

- [x] 2.1 Update `docs/design.md` and every affected `docs/system-design.md` occurrence describing too-new database refusal so refusal is based on the minimum-reader version, additive newer schemas remain readable and unknown modules are ignored; verify `grep -n "newer daemon" docs` wording is consistent and Prettier check passes.
- [x] 2.2 Run daemon typecheck and lint on the database module, focused database tests, then `pnpm run ci` and `openspec validate --all`; record exact check results in Verification evidence and commit verified work with a conventional commit.

## Verification evidence

- `pnpm exec vitest run packages/daemon/src/database/database.test.ts`: passed, 1 test file and 27 tests.
- `pnpm exec eslint packages/daemon/src/database --max-warnings=0`: passed with no output.
- `pnpm --filter @ophinion/daemon run typecheck`: passed (`tsc -b`).
- `grep -n "newer daemon" docs`: no matches; refusal wording is consistent across `docs/design.md` and `docs/system-design.md`.
- `pnpm run ci`: passed (Prettier format check, ESLint, workspace typecheck, build, full Vitest suite and `openspec validate --all`).
- `openspec validate --all`: passed, 22 items passed and 0 failed.

## Workflow follow-up

- Archive this change after review and verification are complete.
- Requires `harden-daemon-database-runtime` to have landed first because both edit the same database module and tests.
