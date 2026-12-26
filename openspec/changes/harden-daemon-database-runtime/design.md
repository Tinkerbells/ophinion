# Design

## Context

See `proposal.md` for motivation. Current implementation lives in `packages/daemon/src/database/index.ts`, `errors.ts` and `types.ts`; tests in `database.test.ts`. Behavior was compared read-only with Paseo at `packages/server/src/server/database/` (commit `64a9667`), which provides a background WAL checkpointer, a journal size limit, a statement-cache parameter budget and lazy `node:sqlite` loading. Implementation stays original Ophinion code.

## Goals / Non-Goals

**Goals:** bound WAL growth, keep routine checkpoint work off the daemon thread with a safe fallback, bound statement-cache memory, lazy runtime loading with a clear compatibility error, deterministic private-file ordering, classified close errors.

**Non-Goals:** configurable tuning, a new checkpoint interval setting, domain tables, changing transaction semantics or migration guarantees, cross-platform Windows worker specifics beyond using `node:worker_threads` with the existing runtime.

## Decisions

### Background WAL checkpointer

- Add `packages/daemon/src/database/wal-checkpointer.ts` with a worker created from a string source (like Paseo's `WalCheckpointer`), but keep it small and dependency-free: worker opens its own `DatabaseSync` connection, waits on shared `Int32Array` state with `Atomics.wait` (wakeable stop), applies `PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON`, and runs `PRAGMA wal_checkpoint(PASSIVE)` every 1 s.
- Transient failures retry with capped exponential backoff (1 s doubling to 30 s); the worker reports failure/recovery through `parentPort` messages so the main thread can log via an optional callback. Exit before stop triggers the on-thread fallback callback.
- `openDaemonDatabase` sets `PRAGMA journal_size_limit = 67108864` (64 MiB) and calls a new `checkpointOffThread(path)` only for real files in WAL mode; this sets `wal_autocheckpoint = 10000` as the writer-side backstop and marks the checkpointer pending. The worker starts after the first committed write, so read-only opens start no thread.
- On worker exit while open, restore `wal_autocheckpoint = 1000` and log through the existing error/warning reporter path (`onCheckpointError` or a renamed/additive callback option; keep the existing option name for compatibility or add `onLog`/`onWarning` — choose one and update tests; avoid breaking exported types unless needed because there are no consumers yet). Recommended: add optional `onWarning` callback (message, error) and keep `onCheckpointError` for blocked close checkpoint; or extend `onCheckpointError`. Pick the smallest surface consistent with current types.
- On `close()`, stop the worker (bounded 2 s wait), wait for stop acknowledgement if possible, then run `PRAGMA wal_checkpoint(TRUNCATE)` as before.
- If `PRAGMA journal_mode = WAL` does not succeed: preserve current fail-safe behavior (open error) unless tests require otherwise; this change does not alter that contract.

### Statement cache hardening

- Keep the existing LRU cache (max 256, configurable via `maxCachedStatements`).
- Add a parameter budget check before using/storing a cached statement: strings with length > 65536 bytes (UTF-8 exact check above 64 KiB, or conservatively length > 64 KiB first) or buffers with byteLength > 64 KiB prepare an uncached statement (`cached: false`) and evict it from the cache if the same SQL was cached previously? At minimum do not store/refresh it in cache; do not evict unrelated entries. Uncached statements run and are not retained.
- `iterate` continues to prepare directly without cache; still track active iterations and reject/close correctly. No need to cache iterating statements; the spec scenario "active iteration prevents cached-statement reuse" must hold — since iterate is not from cache, execute a fresh statement each time, which satisfies it; add a test asserting same-SQL iteration inside one callback works and cached get/run does not reuse a mid-iteration statement. If implementation prefers using the cache for iterate, it must track active statements and refuse reuse; simpler path is fresh statement per iterate.
- Errors during `get`/`all`/`run`/iteration evict cached entries as today; add tests for all methods.

### Lazy runtime loading

- Replace the top-level static `import { DatabaseSync, backup } from 'node:sqlite'` in `index.ts` with a lazy loader using `process.getBuiltinModule('node:sqlite')` when available, falling back to dynamic import is not possible in synchronous code paths; use `createRequire(import.meta.url)` or `process.getBuiltinModule`. Since open is async, `await import('node:sqlite')` works and is simplest; but types can be imported with `import type`. Use `import type` for types and `await import('node:sqlite')` inside `openDaemonDatabase` (and inside `verifyDatabaseIntegrity` / `createPreUpgradeBackup` as needed). This avoids loading on module import because `openDaemonDatabase` is async and only loaded when awaited. For the worker source, use `process.getBuiltinModule` inside the worker script.
- After loading, check `typeof connection.isTransaction === 'boolean'` (Node >= 22.16 behavior) and, if missing, throw an Error explaining a supported Node.js version with `node:sqlite` transaction state is required; wrap as `DatabaseOpenError` through the existing catch.
- `verifyDatabaseIntegrity` is async; load lazily there too. Any synchronous helper that currently imports `DatabaseSync` (e.g. worker code) must receive/load the module lazily.

### File privacy ordering

- In `openDaemonDatabase`, if the file already exists and is not `:memory:`, tighten mode to 0600 (and existing `-wal`/`-shm` if present) before `PRAGMA journal_mode = WAL` / any mutating pragma. Do this right after opening the connection and reading/validating schema compatibility, or before opening? `chmod` path before opening is simplest for the main file; sidecars only exist if already present. Ensure the too-new refusal path still leaves file bytes untouched; chmod does not change content and existing tests compare file bytes only. `chmod` of sidecars before opening is safe. Keep post-WAL/post-migration tightening as well.
- In `createPreUpgradeBackup`, ensure the backup directory exists with mode 0700 and tighten it to 0700 on every use (chmod), then pre-create the temp backup path with `open(temp, 'wx', 0o600)` (or equivalent) and close it before calling `sqliteBackup` so the file is owner-only from the first byte; if `sqliteBackup` requires a non-existing destination, verify behavior and otherwise create inside the private directory and chmod immediately; tests must assert directory/file modes with a pre-existing loose directory under a permissive umask.
- Temp backup cleanup remains.

### Close error classification

- Add `DatabaseCloseError` (or `DatabaseError` with code `'close'`; add `'close'` to `DatabaseErrorCode`) in `errors.ts`, exported from index. `close()` wraps checkpoint/connection close failures in it instead of `DatabaseOpenError`.
- Order in `close()`: mark closed state before checkpoint? Requirement says after a close attempt fails the handle stays unusable and later operations fail as closed. Keep `closed = true` set at start as today, but if `connection.close()` throws, throw `DatabaseCloseError`; a repeated `close()` is a no-op because `closed` is true. `onCheckpointError` remains for non-throwing blocked checkpoint reporting; a thrown checkpoint error during close should be reported via `onCheckpointError` and not abort close? Current behavior catches checkpoint error, reports, then closes; preserve that, and only throw close error if the underlying `connection.close()` fails. (Checkpoint failure itself is best-effort; connection close failure is the close failure.)

### Docs

Update `docs/design.md` Daemon database paragraph: mention lazily loaded SQLite, journal size limit + background checkpointer with fallback, statement-cache parameter bound, permission ordering. Keep `docs/system-design.md` unchanged unless wording conflicts.

## Risks / Trade-offs

- Worker thread in tests/Electron: `node:worker_threads` works in Node and Electron main; if worker creation fails, fall back to on-thread auto-checkpoint and log without failing open. → Tests cover worker start, fallback and stop.
- `sqliteBackup` with pre-created destination file: verify node:sqlite backup behavior; if it refuses or truncates mode, keep the file pre-created 0600 and test the actual resulting mode under a loose umask.
- Lazy `await import('node:sqlite')` inside `openDaemonDatabase` preserves the async open contract; worker source uses `process.getBuiltinModule` and must handle absence by posting a fatal message.
- Active iteration test with uncached iterate: since iterate is uncached, assert cached run/get after an open iterator does not corrupt either; if `node:sqlite` forbids preparing/running while iterating the same SQL? SQLite allows multiple statements; verify with tests.

## Migration Plan

No data migration. Code-only change in the database module and tests; no schema version bump. Rollback is a code revert.

## Open Questions

None.
