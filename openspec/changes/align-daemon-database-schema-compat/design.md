# Design

## Context

See `proposal.md`. Current compatibility check in `packages/daemon/src/database/index.ts`:

- `readSchemaVersions` validates every stored row (including modules not registered) and returns a map.
- `assertCompatibleModules` refuses when `Math.max(stored.version, stored.minReaderVersion) > module.migrations.length`.
- `migrateModule` verifies too-new again via `stored.min_reader_version > known`, computes `from = stored?.version ?? 0`, and writes the version only when pending migrations exist.

Paseo reference (`packages/server/src/server/database/internal/daemon-database.ts`): refuses only when `stored.min_reader_version > known`; iterates registered modules; a stored version above known is treated as current (`from >= known` returns) and unknown modules are ignored.

## Goals / Non-Goals

**Goals:** make `min_reader_version` and `breaking` meaningful; allow additive schema evolution from a newer daemon; keep malformed metadata refusal and unchanged-file guarantees.

**Non-Goals:** downgrades, data backfill, schema table changes, backup changes, per-module naming changes.

## Decisions

- Change `assertCompatibleModules` to refuse only when `stored.minReaderVersion > known`. Do not use `stored.version` for refusal.
- Keep validating every reported row's shape (types, ranges, duplicates) in `readSchemaVersions`; validation is about corruption, not version comparison. Unknown modules pass validation and are otherwise ignored.
- `migrateModule`: keep the early too-new guard on `min_reader_version > known`; `from = stored?.version ?? 0`; `if (from >= known) return` already leaves rows untouched and writes nothing for a newer additive version. Keep the migration-record update writing `version = known` and `min_reader_version` derived from `stored.minReaderVersion` and highest breaking index.
- Ensure the too-new refusal path still runs before mutating pragmas and leaves the database bytes unchanged (existing test).
- Update tests in `packages/daemon/src/database/database.test.ts`:
  - Replace the current "future version is refused" expectation (`version = 7`, `min_reader = 3`, known 3 opens) with an additive-newer-schema test: newer module with an extra additive migration (e.g. `ALTER TABLE ... ADD COLUMN`) opens under the older module definition, rows readable, no migration rerun, stored version preserved.
  - Keep breaking refusal test (min_reader 3 > known 2) and add/adjust a case where stored version > known but min_reader <= known opens, while version <= known with min_reader > known refuses.
  - Add unknown module record ignored (open succeeds, row untouched).
  - Keep malformed metadata refusal tests working.
- Update docs:
  - `docs/design.md` daemon database paragraph: refusal is based on minimum-reader version; additive newer schemas remain readable; unknown modules ignored.
  - `docs/system-design.md` section 4/9 wording that says the database "refuses to open a database changed by a newer daemon before writing to it" must be updated to "refuses to open a database whose schema requires a newer reader than it knows, before writing to it"; unknown modules ignored. Check any other occurrence (`grep -n "newer daemon" docs`).

## Risks / Trade-offs

- An older daemon can now run against a schema changed additively, so additive migrations must stay backward-compatible (no dropped columns/renames without `breaking`). This is the intended contract of `breaking`; docs state it.
- Corrupted `version` above known with low `min_reader_version` opens; the stored row is preserved. This matches the reference and is preferable to blocking on a schema the daemon can read.

## Open Questions

None.
