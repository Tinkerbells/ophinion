# daemon-database Specification

## Purpose

Provides one durable, versioned local database for daemon-owned state with transactional writes, schema migrations, recovery and private storage.

## Requirements

### Requirement: Durable daemon database

The daemon SHALL provide one local database for daemon-owned state that persists committed data across clean and unclean restarts. The database files and directory MUST be private to the current user, and opening a missing database MUST create it without overwriting an existing one.

#### Scenario: Committed data survives reopening

- **GIVEN** a database has committed rows in one transaction
- **WHEN** the connection closes and the database is opened again
- **THEN** the previous committed rows remain readable

#### Scenario: Database files are private

- **WHEN** the daemon creates a new database and its journaling sidecars
- **THEN** the database directory is accessible only by the current user and database files have owner-only permissions

#### Scenario: Existing database is not overwritten

- **GIVEN** a database file already contains committed data
- **WHEN** the daemon opens the same path again
- **THEN** the existing data is preserved and initialization does not replace the file

### Requirement: Synchronous transactions and consistent reads

Database reads and writes SHALL execute synchronously as bounded transactions. A write that throws MUST roll back every change made in that transaction, nested writes MUST roll back only their own work when they fail, and operations on a closed database MUST fail with a closed-database error.

#### Scenario: Failed write rolls back

- **GIVEN** a write transaction has inserted or updated rows
- **WHEN** the transaction callback throws
- **THEN** none of those changes are visible after the failure

#### Scenario: Nested failure preserves outer work

- **GIVEN** an outer write transaction has changed a row and starts a nested write
- **WHEN** the nested write throws and the outer callback handles it
- **THEN** the nested changes are rolled back and the outer changes remain committed when the outer callback returns

#### Scenario: Closed database rejects access

- **GIVEN** a database connection has been closed
- **WHEN** a caller attempts a read or write
- **THEN** the operation fails with a closed-database error and no file changes occur

### Requirement: Versioned schema modules and forward-only migrations

Each domain SHALL register a named schema module with ordered migrations. Opening the database MUST apply only pending migrations in recorded order inside a transaction and MUST never run an applied migration twice. A failed migration MUST roll back that migration and leave the previous schema and data readable.

#### Scenario: First open applies module migrations

- **GIVEN** a registered schema module has pending migrations
- **WHEN** the database opens
- **THEN** each migration runs in order once and the recorded module version matches the applied count

#### Scenario: Reopen does not rerun migrations

- **GIVEN** a database already applied a module's migrations
- **WHEN** it opens again with the same module definition
- **THEN** no migration runs again and the data remains intact

#### Scenario: Failed migration rolls back

- **GIVEN** a pending migration fails partway through
- **WHEN** the database open attempt finishes with an error
- **THEN** the failed migration's schema and data changes are absent and the previously committed version remains readable

### Requirement: Too-new schema refusal

The database MUST refuse to open, before any write, when a stored module requires a newer reader than this daemon knows or has a version beyond the registered migrations. The refusal MUST be a safe classified error and MUST leave the database file unchanged.

#### Scenario: Future module version is refused

- **GIVEN** a database records a module version greater than the running daemon's migration count
- **WHEN** the daemon attempts to open it
- **THEN** opening fails with a schema-too-new error and the stored version and rows remain unchanged

#### Scenario: Breaking migration raises the required reader

- **GIVEN** a module records a breaking migration's minimum reader version above what the running daemon knows
- **WHEN** the daemon opens the database
- **THEN** opening is refused instead of running an older incompatible reader against the schema

### Requirement: Pre-upgrade migration backup

Before applying pending migrations to an existing database schema, the database SHALL create a consistent, verified backup of the previous committed database under the daemon data directory. A brand-new empty database MUST initialize without a pre-upgrade backup. If the backup cannot be created or verified, migration MUST NOT run and the existing database MUST remain unchanged.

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

### Requirement: Crash recovery and checkpointing

The database SHALL recover committed transactions and discard incomplete ones after an unclean close, bound its write-ahead log growth, and checkpoint on a clean close. An unreadable or corrupt database MUST fail safely without being overwritten or truncated.

#### Scenario: Unclean close keeps committed transactions

- **GIVEN** a transaction committed before the connection was left without a clean close
- **WHEN** the database is opened again
- **THEN** the committed rows are present and incomplete uncommitted work is absent

#### Scenario: Unreadable database fails safely

- **GIVEN** a database file is corrupt or cannot be opened
- **WHEN** the daemon attempts to open it
- **THEN** the open fails with a safe database error and the file remains untouched
