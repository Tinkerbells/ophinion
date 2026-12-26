# Design

## Context

See [proposal](proposal.md). The daemon currently persists learning state through its own append-only journal/snapshot and LLM state through separate JSON/JSONL files. The sync foundation deliberately left durable backends for later, and provider-catalog/task durability added narrow JSON stores. No shared transaction, schema-version or indexed query layer exists.

Paseo at commit `64a9667510e356448b472657ece0254f2af563a1` provides the reference pattern: `packages/server/src/server/database/internal/daemon-database.ts` wraps `node:sqlite` with read/write transactions, named schema modules, migration bookkeeping and too-new refusal; `wal-checkpointer.ts` bounds WAL growth; `docs/data-model.md` places daemon-owned entities in `paseo.db`. This design adopts those guarantees with original Ophinion code and a smaller initial surface.

Node 22.22 (repository/test runtime) and Electron 44's bundled Node 24.23 both provide `node:sqlite`; Node 22 emits an experimental warning. Adding an external native SQLite package would introduce ABI and packaging work that Paseo's built-in approach avoids.

## Goals / Non-Goals

**Goals:** one durable daemon database contract; synchronous atomic read/write transactions with nesting; versioned named schema modules with forward-only migrations; safe refusal of newer schemas; pre-migration backup; private file modes; WAL recovery/checkpointing; bounded statements; clear error taxonomy; no existing store rewritten.

**Non-Goals:** domain tables (chat sessions come next), migrating learning or LLM JSON/JSONL stores, background checkpointer worker in this slice, backup export/restore UI or learning backup integration, encryption at rest, multi-process writers, SQLite extension loading, plugin access or query builder abstractions.

## Paseo references

Consulted read-only at Paseo commit `64a9667510e356448b472657ece0254f2af563a1`; no source copied. If implementation later adapts Paseo code, files MUST carry the Apache-2.0 notice and appear under Paseo in `THIRD_PARTY_NOTICES.md`.

| Behavior adopted                                  | Paseo reference                                                                 | Ophinion adaptation                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `node:sqlite` database wrapper and transactions   | `packages/server/src/server/database/internal/daemon-database.ts`               | Original implementation; synchronous callbacks, nested savepoints, bounded statement cache, async open/backup |
| Named schema modules and migration bookkeeping    | `database/internal/daemon-database.ts`, `database/daemon-database.test.ts`      | Original module validation, version/min-reader bookkeeping, transaction rollback and pre-upgrade backup       |
| WAL mode, full-sync durability and bounded WAL    | `database/internal/daemon-database.ts`, `database/internal/wal-checkpointer.ts` | Auto-checkpoint plus explicit close checkpoint; no background worker in this slice                            |
| Database location, privacy and upgrade boundaries | `docs/data-model.md` (§daemon database), `docs/architecture.md`                 | `<dataDir>/daemon.db`; no domain store migration yet; backup semantics documented for future consumers        |

## Decisions

### Open contract and file layout

Expose `packages/daemon/src/database/` with:

- `openDaemonDatabase({ path, modules, now?, backupDirectory?, onCheckpointError? }): Promise<DaemonDatabase>` and `DaemonDatabase`: `read<T>(fn)`, `write<T>(fn)`, `close()`, plus `isClosed` if useful.
- `SchemaModule { name, migrations }`, `Migration { up(sql), breaking?: boolean }`, and `ReadSql`/`WriteSql` methods (`get`, `all`, `iterate`, `run`, `exec`) bound to parameter placeholders; callbacks are synchronous and returning a thenable is rejected before it can leak an open transaction.
- Error classes with stable codes: `DatabaseOpenError`, `DatabaseClosedError`, `DatabaseSchemaTooNewError`, `DatabaseMigrationError`, `DatabaseBackupError`. Messages may name the database path/module and SQLite result, never bound parameter values, row contents or secrets.

Database path defaults to `<dataDir>/daemon.db` for consumers; the layer takes an explicit path so tests can use temporary directories or `:memory:`. Parent directory is created/normalized to `0700`; database and WAL/SHM files are owner-only (`0600`) before data is written and tightened on existing files where possible. The daemon's existing instance lock remains the single-writer guard; SQLite `busy_timeout` handles transient lock contention.

`openDaemonDatabase` is asynchronous because a pending migration must write and verify a pre-upgrade backup using `node:sqlite`'s async backup API. Non-migration opens still finish quickly; callers await startup in the daemon composition root.

### Connection pragmas and journaling

On open: `PRAGMA journal_mode = WAL`, `foreign_keys = ON`, `synchronous = FULL`, `checkpoint_fullfsync = ON`, `temp_store = MEMORY`, `busy_timeout = 5000`, `secure_delete = ON`, and `auto_vacuum = INCREMENTAL` for a newly created/empty database (existing `auto_vacuum` is preserved). Set `wal_autocheckpoint` to a bounded page count (about 1000 pages) so a long-lived daemon does not let WAL grow without checkpoints; clean `close()` runs `PRAGMA wal_checkpoint(TRUNCATE)` before closing and is idempotent. A checkpoint failure on close is reported through the configured reporter but still closes the handle. No dedicated background checkpointer worker is added in this slice; the auto-checkpoint bound and close checkpoint provide the initial guarantee, with a worker possible later behind the same contract.

### Transactions and reads

- Top-level `read` runs a deferred transaction and commits/rolls back on return; calling `read` inside `write` or another `read` joins the outer transaction.
- Top-level `write` runs `BEGIN IMMEDIATE`, commits on normal return and rolls back on throw. Nested `write` uses a named savepoint; a throw rolls back to that savepoint and releases it, leaving the outer transaction usable if the outer callback catches the error.
- Row iteration is lazy but bounded to the callback lifetime; all statements close/clear on transaction exit and database close. A bounded LRU/FIFO prepared-statement cache (256 entries) is keyed by exact SQL text; cache hits never cross transactions unsafely.
- State checks reject calls after close, reject async callbacks, and map SQLite constraint/corruption errors without exposing values. A write that fails before commit leaves no partial effect.

### Schema modules, migrations and compatibility

Create a private metadata table `schema_versions(module TEXT PRIMARY KEY, version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL, updated_at TEXT NOT NULL)`. Module names are validated bounded identifiers; the caller owns table prefixes, and migrations are plain synchronous SQL callbacks using `WriteSql`.

On open, for each registered module:

1. Read the stored version and minimum-reader version.
2. Refuse before any write if stored `version > migrations.length` or stored `min_reader_version > migrations.length` (too-new schema), or if a stored record is malformed/duplicate. The file stays untouched.
3. Compute `min_reader_version` from the highest `breaking` migration index (1-based) applied; additive migrations leave it at the first readable version. A breaking migration is explicit in the module definition so an older daemon refuses the database instead of misreading it.
4. If any module has pending migrations, create the pre-upgrade backup, then apply all pending migrations for all modules in one `BEGIN IMMEDIATE` transaction, updating `schema_versions` in the same transaction. A failed migration rolls back the whole open attempt and rethrows a safe error; applied migrations never rerun.

### Pre-upgrade backup

Before the migration transaction writes anything, if at least one module has pending migrations on an existing non-empty database, checkpoint the current connection and use `node:sqlite`'s `backup()` to write a consistent snapshot to a temp file under a private `pre-upgrade/` directory beside the database, `fsync`/`rename` it into place, and verify it with a read-only connection's `PRAGMA integrity_check`. Verify failure deletes the temp file and aborts with `DatabaseBackupError`; no migration runs. Backup filenames carry timestamp and a unique suffix, never overwrite an existing file, and remain available for manual rollback. No backup is created when all modules are current or on a brand-new empty database. This satisfies the system-design rule to preserve a pre-migration snapshot before forward migration without changing the learning store's separate backup format.

### Corruption and runtime limits

A file that cannot be opened, fails SQLite integrity/open checks, or carries malformed schema metadata fails with `DatabaseOpenError` without deleting or rewriting the file. Consumers surface their own safe public failure. Long synchronous queries block the daemon event loop; domain schemas must use indexed, bounded page queries. The database has no encryption at rest beyond owner-only filesystem permissions in v1, consistent with the local single-user threat model.

## Risks / Trade-offs

- **`node:sqlite` is experimental on Node 22** → tests/CI use Node 22.22 and Electron 24 supports the API; pin the runtime requirement and keep the wrapper small so a future Node upgrade or adapter change is localized. Test logs may show an experimental warning.
- **Synchronous API blocks the event loop** → all domain tables and paging queries are indexed/bounded; heavy analytics or long scans stay out of the daemon path.
- **WAL sidecar permissions and crash recovery** → create/tighten file modes before WAL sidecars, test unclean reopen, and checkpoint on close; auto-checkpoint bounds growth for long-running daemons.
- **Backup cost on migration** → only when pending migrations exist; backup failure aborts safely rather than running an unbacked migration. Pre-upgrade files accumulate; operator cleanup/retention policy belongs with daemon backup documentation.
- **No background checkpointer worker** → a busy writer can hold WAL between checkpoints; auto-checkpoint plus close checkpoint is adequate for the single-user workload and a background worker can be added behind the same database contract if measured.
- **Existing stores stay untouched** → chat sessions and future stores must explicitly register schema modules and consume this database; the learning journal and LLM files are not migrated by this change.
