# Tasks

## 1. Background WAL checkpointing and WAL size limit

- [x] 1.1 Set `PRAGMA journal_size_limit` (64 MiB) on file databases, add `packages/daemon/src/database/wal-checkpointer.ts` with a worker that opens its own connection, checkpoints passively every second and retries transient locks with capped exponential backoff, start it after the first committed write, keep a 10,000-page writer auto-checkpoint backstop, and fall back to 1000-page on-thread auto-checkpoint when the worker exits or fails to start; stop the worker cleanly on `close()`. Verify focused tests cover worker checkpointing, WAL fallback, worker stop and clean close, and that errors never propagate from the worker exit path.
- [x] 1.2 Update `docs/design.md` daemon database paragraph for the journal size limit and background checkpointer; verify Prettier check passes.

## 2. Statement cache bounds

- [x] 2.1 Bypass the statement cache when bound string or buffer parameters exceed 64 KiB, keep the LRU count bound, ensure an actively iterating statement is never reused for another query, and evict cached statements on execution errors for `get`, `all`, `run` and iteration. Verify unit tests cover large string and buffer params, repeated large-param calls, concurrent iteration with the same SQL, LRU pressure and error eviction.

## 3. Lazy runtime loading and closed-file permissions

- [x] 3.1 Load `node:sqlite` only when a database is opened or verified, verify the loaded connection exposes transaction-state capability and fail with a clear database open error when the runtime is missing or too old, while importing the module without opening loads no SQLite runtime and emits no experimental warning. Verify tests cover import-without-open behavior and unsupported-runtime error classification (inject/mock runtime absence as needed without mutating globals across tests).
- [x] 3.2 Tighten an existing database file and any existing journal sidecars to owner-only before enabling WAL or running mutating pragmas, and ensure the pre-upgrade backup directory is owner-only and the backup temp file is owner-only before backup content is written; preserve the too-new refusal leaving file bytes unchanged. Verify tests cover loose pre-existing database permissions under a permissive umask, sidecar creation, loose pre-existing backup directory permissions and backup file mode.

## 4. Close failure classification

- [x] 4.1 Add a classified close error (new `DatabaseCloseError` with code `close` or equivalent) and report connection-close failures through it instead of `DatabaseOpenError`; after a failed close the handle remains unusable and later operations fail with the closed error, while a repeated close is a no-op. Verify unit tests cover close failure classification, post-failure access and idempotent close.

## 5. Integrated verification

- [x] 5.1 Run `pnpm exec vitest run packages/daemon/src/database/database.test.ts`, daemon typecheck and lint on the database module, then `pnpm run ci` and `openspec validate --all`; confirm no temporary database or WAL files remain outside temp directories and record exact check results in Verification evidence. Commit the verified work with a conventional commit.

## Verification evidence

- 2026-12-26:
  - `pnpm exec vitest run packages/daemon/src/database/database.test.ts`: passed (1 test file, 24 tests).
  - `pnpm --filter @ophinion/daemon run typecheck`: passed (`tsc -b`, no errors).
  - `pnpm exec eslint packages/daemon/src/database --max-warnings=0`: passed (0 problems).
  - `pnpm run ci`: passed (Prettier, ESLint, workspace typecheck, build, Vitest: 157 test files and 1674 tests, OpenSpec validation: 22 items).
  - `openspec validate --all`: passed (22 items).
  - Import probe on built `packages/daemon/dist/database/index.js`: imported without loading `node:sqlite` or emitting an ExperimentalWarning.
  - No database, WAL or SHM files remained outside temporary directories after the checks.

## Workflow follow-up

- Archive this change after review and verification are complete.
- The `align-daemon-database-schema-compat` change lands after this one to avoid concurrent edits in the same database module.
