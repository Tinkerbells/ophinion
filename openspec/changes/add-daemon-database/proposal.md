# Proposal

## Why

Ophinion currently spreads daemon state across bespoke stores: the learning domain uses its own append-only journal and snapshot, while LLM configuration, catalogs and task logs use separate JSON/JSONL files. The planned durable chat sessions—and future daemon-owned state that needs ordered queries, indexed paging and cross-entity transactions—should not grow another bespoke file format. Paseo demonstrates a suitable foundation: one daemon-owned SQLite database built on Node's built-in `node:sqlite`, with synchronous transactions, schema modules, ordered migrations and WAL recovery. Establishing that shared durable layer first lets chat session persistence and later stores consume one tested contract.

## What Changes

- Add a shared daemon database layer using Node's built-in SQLite support (no external runtime package) at `<dataDir>/daemon.db`.
- Provide synchronous read and write transactions with rollback on throw, nested transaction/savepoint behaviour, consistent reads and a closed-database error contract.
- Provide ordered, versioned schema modules with forward-only migrations, recorded module versions and minimum-reader versions, atomic migration rollback and safe refusal of databases changed by a newer daemon.
- Create a consistent pre-upgrade backup before applying any pending migration and refuse migration if the backup cannot be created or verified.
- Open the database with private file modes, write-ahead logging, foreign keys, full-sync durability, bounded statement caching, bounded WAL checkpointing and a checkpoint on close.
- Verify open/reopen, failed migrations, too-new schemas, corrupt files, crash-style reopen, transaction nesting, permissions and closed-database behaviour in daemon unit tests. No existing store is migrated by this change.

## Capabilities

### New Capabilities

- `daemon-database`: one durable local database contract for daemon-owned state, including transactions, schema modules/migrations, too-new refusal, pre-upgrade backups, file privacy and recovery behaviour.

### Modified Capabilities

None.

## Impact

Affects `packages/daemon` (new database module and tests), package build/typecheck configuration if needed, and storage/upgrade documentation (`docs/design.md`, `docs/system-design.md`). No protocol, client, UI, provider or learning behaviour changes, and no data migration is required. The running daemon requires a Node.js runtime with built-in `node:sqlite` (Node 22.5+; CI Node 22 and the bundled Electron Node 24 both provide it; Node 22 emits an experimental warning).

Paseo at commit `64a9667510e356448b472657ece0254f2af563a1` is the behavioral reference for a daemon-owned `node:sqlite` database, schema modules/migrations, WAL checkpointing and too-new schema refusal (`packages/server/src/server/database/`, `docs/data-model.md`). Implementation is original Ophinion code; no Paseo source is copied.

Out of scope: migrating the learning journal or existing LLM JSON/JSONL stores into the database; chat session tables and session persistence (the follow-up `add-chat-session-persistence` change consumes this layer); backup/restore UI or merging the database into the learning backup export; replication, encryption at rest, multi-process writers, SQLite extension loading, or plugin database access.
