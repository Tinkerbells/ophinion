# Spec Delta

## MODIFIED Requirements

### Requirement: Durable daemon database

The daemon SHALL provide one local database for daemon-owned state that persists committed data across clean and unclean restarts. The database files and directory MUST be private to the current user, and opening a missing database MUST create it without overwriting an existing one. Existing database files with looser permissions MUST be tightened to owner-only before journal sidecars are created, and the database MUST be usable through a supported runtime only.

#### Scenario: Committed data survives reopening

- **GIVEN** a database has committed rows in one transaction
- **WHEN** the connection closes and the database is opened again
- **THEN** the previous committed rows remain readable

#### Scenario: Database files are private

- **WHEN** the daemon creates a new database and its journaling sidecars
- **THEN** the database directory is accessible only by the current user and database files have owner-only permissions

#### Scenario: Existing loose permissions are tightened before sidecars

- **GIVEN** an existing database file has group- or world-readable permissions
- **WHEN** the daemon opens it
- **THEN** the database file is tightened to owner-only before write-ahead-log sidecars are created, and the sidecars are owner-only

#### Scenario: Existing database is not overwritten

- **GIVEN** a database file already contains committed data
- **WHEN** the daemon opens the same path again
- **THEN** the existing data is preserved and initialization does not replace the file

### Requirement: Pre-upgrade migration backup

Before applying pending migrations to an existing database schema, the database SHALL create a consistent, verified backup of the previous committed database under the daemon data directory. A brand-new empty database MUST initialize without a pre-upgrade backup. If the backup cannot be created or verified, migration MUST NOT run and the existing database MUST remain unchanged. Backup files and the backup directory MUST be owner-only before any backup content is written.

#### Scenario: Pending migration creates a backup first

- **GIVEN** a database has committed data and a module has a pending migration
- **WHEN** the database opens and upgrades successfully
- **THEN** a readable pre-upgrade backup exists alongside the database and the upgraded data is committed

#### Scenario: Backup failure aborts migration

- **GIVEN** the pre-upgrade backup cannot be written or fails verification
- **WHEN** the database tries to apply a pending migration
- **THEN** the open fails safely, no migration statement applies and the previous database remains unchanged

#### Scenario: No pending migration creates no backup

- **GIVEN** all registered module versions are already current
- **WHEN** the database opens
- **THEN** no new pre-upgrade backup is created

#### Scenario: Backup artifacts are private from creation

- **GIVEN** a backup directory already exists with looser permissions
- **WHEN** the database writes a pre-upgrade backup
- **THEN** the directory and the backup file are owner-only before backup content is written

### Requirement: Crash recovery and checkpointing

The database SHALL recover committed transactions and discard incomplete ones after an unclean close, bound its write-ahead log growth and keep routine checkpoints off the committing thread, and checkpoint on a clean close. A corrupt or unreadable database MUST fail safely without being overwritten or truncated.

#### Scenario: Unclean close keeps committed transactions

- **GIVEN** a transaction committed before the connection was left without a clean close
- **WHEN** the database is opened again
- **THEN** the committed rows are present and incomplete uncommitted work is absent

#### Scenario: Committing a write does not run routine checkpoints on the calling thread

- **GIVEN** a database entered WAL mode and has committed at least one write
- **WHEN** later writes commit on the daemon thread
- **THEN** routine checkpoints run on a background worker and the writer keeps only a bounded auto-checkpoint backstop

#### Scenario: Stopped background checkpointer falls back safely

- **GIVEN** the background checkpointer is running or could not start
- **WHEN** it exits unexpectedly
- **THEN** the database resumes bounded on-thread auto-checkpointing without failing writes

#### Scenario: Write-ahead log growth is limited

- **GIVEN** the database performs many writes and checkpoints over its lifetime
- **WHEN** checkpoints complete
- **THEN** the write-ahead log is truncated to the configured journal size limit

#### Scenario: Unreadable database fails safely

- **GIVEN** a database file is corrupt or cannot be opened
- **WHEN** the daemon attempts to open it
- **THEN** the open fails with a safe database error and the file remains untouched

## ADDED Requirements

### Requirement: Bounded prepared-statement memory

Cached prepared statements MUST be bounded in count and MUST NOT retain bound parameter values when the bound parameters exceed 64 KiB of string or buffer content. A cached statement that is actively iterating MUST NOT be reused by another query until the iteration closes.

#### Scenario: Large bound parameters bypass the statement cache

- **GIVEN** a query binds a string or buffer larger than 64 KiB
- **WHEN** the query runs through a cached-read or cached-write method
- **THEN** the statement is not retained in the statement cache and repeated calls with the same SQL still succeed

#### Scenario: Active iteration prevents cached-statement reuse

- **GIVEN** a cached prepared statement is mid-iteration inside a transaction callback
- **WHEN** the same SQL is executed again before the iteration closes
- **THEN** the statement cache does not hand out the active statement, and both iterations complete correctly

#### Scenario: Failed cached execution is evicted

- **GIVEN** a cached prepared statement throws during execution
- **WHEN** the same SQL is prepared again in the transaction
- **THEN** a fresh statement is prepared and execution succeeds

### Requirement: Lazy runtime loading and compatibility check

Importing the database module SHALL NOT load the SQLite runtime or emit its experimental warning. Opening a database MUST load the runtime only when needed and MUST fail with a clear error naming the required Node.js SQLite capabilities when the runtime is missing or too old.

#### Scenario: Importing without opening does not load SQLite

- **GIVEN** a process imports the daemon database module
- **WHEN** no database is opened
- **THEN** the module loads without loading the SQLite runtime or emitting its experimental warning

#### Scenario: Unsupported runtime is reported clearly

- **GIVEN** the running Node.js runtime lacks the SQLite API or its transaction-state capability
- **WHEN** the database is opened
- **THEN** opening fails with an error stating that a supported Node.js version is required, classified as a database open error

### Requirement: Classified close failure

Closing the database SHALL report checkpoint or connection-close failures as classified database close errors, never as open errors. After a close attempt fails, the handle MUST remain unusable and later operations MUST fail as closed.

#### Scenario: Checkpoint failure during close is classified

- **GIVEN** the write-ahead-log checkpoint or connection close fails while closing
- **WHEN** the close operation reports the failure
- **THEN** the error is a classified close failure, does not claim the database could not be opened, and later reads or writes fail with a closed-database error

#### Scenario: Closed handle rejects subsequent close as a no-op

- **GIVEN** a database handle has been closed
- **WHEN** the caller closes it again
- **THEN** the second close is a no-op and does not throw
