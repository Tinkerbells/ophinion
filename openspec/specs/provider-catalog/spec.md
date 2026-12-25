# provider-catalog Specification

## Purpose

Presents provider statuses and model catalogs promptly and without empty flashes by keeping last-known data visible while refreshing, browsing and curating models, and rendering provider forms from daemon metadata.

## Requirements

### Requirement: Stale catalogs stay visible

The Models destination and model picker SHALL display last-known provider statuses and model catalogs while data is stale or refreshing, marking staleness without replacing the list with an empty or loading state. A successful refresh MUST clear the stale marking; a failed refresh MUST keep the last known catalog and show a safe diagnostic.

#### Scenario: Stale catalog after daemon restart

- **WHEN** the client opens Models or the picker after a daemon restart that restored a stale catalog
- **THEN** the previous models remain visible with a stale or checking indicator while refresh runs

#### Scenario: Refresh keeps current list

- **WHEN** a provider is being refreshed while its models are on screen
- **THEN** the existing rows remain visible until the refreshed result arrives and are not replaced by an empty list

#### Scenario: Failed refresh keeps data visible

- **WHEN** the refresh fails
- **THEN** the previous catalog remains visible with a safe diagnostic and stale marking

### Requirement: Coalesced refresh on open

Opening Models or the model picker SHALL request at most one stale refresh per provider, coalescing concurrent opens and backing off after repeated failures. An explicit refresh or test action MUST always be available. The client MUST NOT poll providers continuously or auto-refresh while disconnected.

#### Scenario: Opening the picker triggers one refresh

- **WHEN** the learner opens the picker while a provider catalog is stale
- **THEN** one refresh is requested for that provider and a second open while it runs sends no duplicate request

#### Scenario: Repeated failure backs off

- **WHEN** provider refresh keeps failing
- **THEN** automatic attempts back off and the learner can still trigger an explicit refresh

#### Scenario: Disconnected client makes no automatic requests

- **WHEN** the client has no daemon connection
- **THEN** no automatic provider refresh request is sent and the UI shows a safe disconnected or stale state

### Requirement: Checked and refreshing status

Models SHALL show when a provider was last checked and whether a refresh or probe is in progress, using accessible text and state that does not rely on color alone.

#### Scenario: Refresh progress is announced

- **WHEN** a provider is checked or refreshed
- **THEN** its busy state is announced and the completed state shows when it was last checked

#### Scenario: Missing check time

- **WHEN** a provider has never answered or has no recorded check time
- **THEN** Models does not fabricate a timestamp and shows an explicit unchecked state

### Requirement: Search and grouping of models

The model picker and Models model list SHALL group models by provider and allow searching by model id, label and provider label, preserving availability and stale markings. Hidden or removed models MUST NOT be selectable.

#### Scenario: Search across providers

- **WHEN** the learner enters a query matching a model in one provider and a provider label matching another
- **THEN** matching models are shown grouped under their providers and nonmatching models are hidden

#### Scenario: Unavailable model in search

- **WHEN** a search result is stale or unavailable
- **THEN** it remains identifiable with its safe reason and cannot be selected as a ready model

### Requirement: Manual model entries and visibility curation

Models SHALL let the learner add a manual model entry and hide or restore discovered models for a provider through the curation operations, showing validation errors without losing entered input.

#### Scenario: Add a manual model

- **WHEN** the learner enters a valid new model id and label
- **THEN** the model appears in the provider's effective catalog and is selectable after confirmation

#### Scenario: Hide and restore a model

- **WHEN** the learner hides a discovered model and later restores it
- **THEN** the model leaves and returns to the selectable list without deleting its discovery data

#### Scenario: Invalid manual entry

- **WHEN** the learner submits a blank id, duplicate id or attempts to hide the default model
- **THEN** the action is rejected with field feedback and the existing input and catalog remain available

### Requirement: Metadata-driven provider forms

The Models destination SHALL build provider configuration fields from daemon provider-type metadata, supporting text, command, number, toggle, select and secret kinds, conditional visibility, defaults and option labels. Secret fields MUST be write-only and display presence only.

#### Scenario: `omp` form from metadata

- **WHEN** the learner opens the edit form for an `omp` provider
- **THEN** command, model, timeout, host-consent and mode fields render from metadata with the declared defaults and select options

#### Scenario: Conditional and secret fields

- **WHEN** a visibility rule hides a field or a secret is already stored
- **THEN** the hidden field is not shown and the secret shows a presence state without revealing its value

#### Scenario: Unknown provider type

- **WHEN** a configuration references a provider type with no registered metadata
- **THEN** it is shown read-only with a safe explanation and cannot be edited through a guessed form

### Requirement: Persistent client catalog cache

The client SHALL keep a bounded persistent cache of last-known non-secret provider snapshots, model catalogs and provider-type metadata scoped to a stable daemon identity, so a remote or restarted client can show the previous models before or without a live connection. The cache MUST be stale-while-revalidate display state only and MUST NOT enable offline provider edits, task submission or queued actions.

#### Scenario: Cold start with unreachable remote daemon

- **WHEN** a client that previously synced a remote daemon starts while the daemon is unreachable
- **THEN** Models and the model picker show the cached providers and models marked stale or disconnected instead of an empty state, and actions that require the daemon remain blocked with a safe reason

#### Scenario: Cache updates and preserves last known data

- **WHEN** a live provider sync succeeds or a refresh fails
- **THEN** the cache is updated on success and keeps the last known catalog on failure, and the next startup shows that cached state as stale until revalidated

#### Scenario: Corrupt or oversized cache is ignored safely

- **WHEN** persisted client cache data is corrupt, has an unsupported version or exceeds its configured byte bound
- **THEN** the client ignores or evicts it without crashing and starts with an empty live state

#### Scenario: Cache is secret-free and daemon-scoped

- **WHEN** catalog state is written to or read from the persistent cache
- **THEN** it contains no secret values, runtime tokens, host paths or raw provider bodies, and cache entries for one daemon are not shown for another daemon identity

### Requirement: Catalog state is scoped and secret-free

Provider catalog state shown by the client MUST be scoped to the connected daemon identity and MUST NOT contain secret values, runtime tokens, host paths or raw provider bodies. Switching to another daemon MUST clear the active in-memory view of the previous daemon's providers and catalogs.

#### Scenario: Switch daemon connection

- **WHEN** the client disconnects from one daemon and connects to another daemon identity
- **THEN** the previous daemon's providers and model catalogs are cleared from the active view and another daemon's cache is loaded only under its own identity

#### Scenario: No secrets in displayed catalog state

- **WHEN** provider snapshots are projected to the client or cached for display
- **THEN** only secret presence flags appear and no secret value or raw provider payload is present
