# Proposal

## Why

The shared daemon database layer (`packages/daemon/src/database/`) landed in `add-daemon-database` without runtime hardening that the Paseo reference provides and that the planned chat-session persistence will need: WAL checkpoints run on the committing thread and the WAL has no size limit, the statement cache can retain large bound parameters, the module loads `node:sqlite` eagerly without a runtime check, private-file tightening happens after WAL sidecars are created and after a backup temp file is written, and a failed close is reported as an open error. All are small, localized fixes that should land before any domain schema consumes the layer.

## What Changes

- Bound WAL growth: set a journal size limit, move routine checkpoints to a background worker thread started on the first committed write, keep a writer-side auto-checkpoint backstop, and fall back to on-thread auto-checkpointing if the worker exits.
- Add a bound on cached prepared-statement memory: statements whose bound parameters exceed 64 KiB bypass the statement cache, and a cached statement that is actively iterating cannot be reused until the iteration closes.
- Load `node:sqlite` only when a database is opened and fail with a clear runtime error when the Node API is missing or too old, so importing the module emits no experimental warning and unrelated CLI/daemon paths do not load SQLite.
- Tighten existing database files to owner-only permissions before WAL sidecars are created, and create/tighten pre-upgrade backup files and directories owner-only before backup content is written.
- Report close/checkpoint failures as classified close errors instead of open errors, and keep the handle unusable after a failed close.
- Verify each fix with focused database tests and run the repository checks; update `docs/design.md` where documented behavior changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `daemon-database`: private-file ordering, WAL size and checkpoint behavior, prepared-statement memory bound, runtime/import behavior and close-failure classification.

## Impact

Affects `packages/daemon/src/database/` (wrapper, a new WAL checkpointer worker module and tests) and `docs/design.md`. No domain schema, protocol, client, UI, learning or LLM store behavior changes, and no data migration is required. Node runtime requirement stays `node:sqlite` (Node 22.16+ behavior is checked at open).

Out of scope: domain tables or chat session persistence, migrating existing learning/LLM stores, a configurable checkpoint interval or database tuning surface, encryption at rest, multi-process writers, and archive/backup export UI.
