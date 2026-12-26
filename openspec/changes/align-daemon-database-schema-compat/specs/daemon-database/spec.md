# Spec Delta

## MODIFIED Requirements

### Requirement: Too-new schema refusal

The database MUST refuse to open, before any write, when a registered module requires a newer reader than the running daemon knows or when stored schema metadata is malformed, leaving the database file unchanged. Additive newer schemas and unknown modules MUST remain readable.

#### Scenario: Future module version is refused

- **GIVEN** a database records a module whose stored version and minimum-reader version are both greater than the running daemon's migration count
- **WHEN** the daemon attempts to open it
- **THEN** opening fails with a schema-too-new error and the stored version and rows remain unchanged

#### Scenario: Breaking migration raises the required reader

- **GIVEN** a module records a breaking migration's minimum-reader version above what the running daemon knows
- **WHEN** the daemon opens the database
- **THEN** opening is refused instead of running an older incompatible reader against the schema

#### Scenario: Additive newer schema remains readable by an older daemon

- **GIVEN** a newer daemon applied only additive migrations and the recorded minimum-reader version is not above the running daemon's migration count
- **WHEN** the older daemon opens the database
- **THEN** the database opens, no migration runs for that module, its rows remain readable and its stored version is preserved

#### Scenario: Unknown modules are ignored

- **GIVEN** a database records a schema module the running daemon does not register
- **WHEN** the daemon opens the database
- **THEN** opening succeeds and the unknown module's schema record and rows are left untouched

#### Scenario: Malformed schema metadata is refused

- **GIVEN** a stored schema record has a non-integer version, a minimum-reader version above its version, or duplicate module rows
- **WHEN** the daemon opens the database
- **THEN** opening fails safely with a database error and the stored metadata is not modified
