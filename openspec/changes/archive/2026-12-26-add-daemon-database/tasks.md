# Tasks

## 1. Core database contract

- [x] 1.1 Add the daemon database module with async open, private directory/file creation, connection pragmas (WAL, foreign keys, full-sync durability, busy timeout, secure delete, incremental auto-vacuum for empty databases), bounded prepared-statement cache and idempotent checkpointing close; verify file-mode, pragma, reopen, close and statement-cache unit tests pass.
- [x] 1.2 Add synchronous read/write transaction helpers with rollback on throw, consistent reads, nested read joining and nested write savepoints, closed-database rejection and rejection of async callbacks; verify unit tests cover rollback, nested failure/outer commit, read-in-write visibility, closed access and error classification.
- [x] 1.3 Add the schema module registry and `schema_versions` bookkeeping with module-name validation, ordered pending migrations, version/minimum-reader computation from breaking migrations, too-new refusal before writes, atomic migration transaction rollback and safe migration error classification; verify unit tests cover fresh install, idempotent reopen, additive upgrade, breaking minimum-reader refusal, future-version refusal leaving the file untouched and failed-migration rollback.

## 2. Upgrade backup and recovery guarantees

- [x] 2.1 Add pre-upgrade backup creation before pending migrations on an existing non-empty database using a private directory, atomic temp-to-final rename, integrity verification and safe `DatabaseBackupError`; skip backup when no migration is pending or the database is brand-new empty, and abort without migration when backup or verification fails. Verify unit tests cover backup content, no-pending/fresh-install skip, backup failure, verification failure and unchanged source database on abort.
- [x] 2.2 Verify crash-style recovery and corruption handling with tests that reopen committed WAL data without a clean close, discard uncommitted work, refuse corrupt/unreadable files without rewriting them, and exercise WAL autocheckpoint/close checkpoint behaviour. Document the daemon database path, permissions, WAL/checkpoint, migration/backup and upgrade rules in `docs/design.md` and `docs/system-design.md`; verify Prettier and documentation consistency.

## 3. Integration checks

- [x] 3.1 Run daemon typecheck/lint and focused database tests, then `pnpm run ci`; verify no existing learning/LLM store behaviour changes and no test database or WAL files remain outside temporary directories. Record the Node `node:sqlite` compatibility note and exact check results in the task or change evidence.

## Verification evidence

- 2026-12-26: `pnpm exec vitest run packages/daemon/src/database/database.test.ts` passed 12 tests; daemon typecheck and ESLint on `packages/daemon/src/database` passed; `pnpm run ci` passed (157 test files, 1662 tests, 20 OpenSpec items) on Node 22.22 with the expected `node:sqlite` ExperimentalWarning; Electron 44 bundled Node 24.23 provides `node:sqlite`. No database or WAL files remained outside temporary directories. Paseo was consulted only; implementation is original Ophinion code.

## Workflow follow-up

- Archive the change after review and verification are complete.
- Then apply `add-chat-session-persistence` on top of the shared daemon database contract.
