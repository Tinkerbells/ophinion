# Proposal

## Why

The shared daemon database refuses to open whenever a stored module version is greater than the running daemon's known migrations (`Math.max(version, min_reader_version) > known`). That makes `min_reader_version` and the `breaking` migration flag meaningless: a migration explicitly marked additive is still refused by an older daemon, even though the column exists precisely to distinguish readable additive changes from breaking ones. The Paseo reference refuses only when the stored minimum-reader version exceeds what the daemon knows, opening additive newer databases and ignoring unknown modules. `docs/system-design.md` and `docs/design.md` also describe the stricter rule and must be aligned.

## What Changes

- Refuse a database only when a registered module's stored minimum-reader version is greater than the running daemon's migration count; malformed schema metadata is still refused before writes.
- Treat a stored module version above the known count with an acceptable minimum-reader version as readable: run no migrations for that module and leave its rows untouched.
- Ignore schema records for modules not registered by the running daemon instead of treating the database as unreadable for them.
- Keep `breaking` migrations raising the minimum-reader version so older daemons refuse schemas they cannot read.
- Update tests and daemon storage documentation (`docs/design.md`, `docs/system-design.md`) to the new compatibility rule.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `daemon-database`: too-new schema refusal and additive newer-schema compatibility.

## Impact

Affects `packages/daemon/src/database/` tests and implementation, plus storage upgrade wording in `docs/design.md` and `docs/system-design.md`. No schema table change, no data migration, no protocol/client/UI change. Older daemons may now open databases changed by a newer daemon through additive migrations; rollback from a breaking migration still requires the pre-upgrade backup.

Out of scope: changing migration ordering, adding downgrade migrations, changing backup/restore behavior, domain schemas or chat session persistence.
