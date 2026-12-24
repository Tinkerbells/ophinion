# plugin-host Specification

## Purpose

Defines daemon-side installation, activation and cleanup of trusted local server plugins with explicit capability enforcement, contribution management, failure containment and observable host state.

## Requirements

### Requirement: Host installs trusted plugins from local directories

The daemon-side plugin host SHALL install plugins from local directories containing a valid manifest and a prebuilt server entry. Installation MUST NOT use the network, compile source, or mutate the source directory.

#### Scenario: Install a local directory

- **WHEN** a user installs a directory containing a valid manifest and server entry
- **THEN** the host records the plugin in a disabled state and exposes it in host state without executing its entry.

#### Scenario: Invalid plugin is not recorded

- **WHEN** installation encounters a missing or invalid manifest, a missing server entry, or a version mismatch
- **THEN** the host rejects the installation with a stable error and does not add or alter a plugin record.

#### Scenario: Install does not modify source

- **WHEN** a plugin is installed, enabled, reloaded, or removed
- **THEN** the plugin's source directory remains unchanged.

### Requirement: Host manages plugin lifecycle explicitly

The host SHALL support enabling, disabling, reloading, and removing installed plugins. Removal MUST stop a running plugin, remove its record and contributions, and leave its source directory on disk.

#### Scenario: Enable activates a consented plugin

- **WHEN** a disabled plugin has all requested capabilities granted and the user enables it
- **THEN** the host activates its server entry and records it as ready when activation succeeds.

#### Scenario: Disable stops a ready plugin

- **WHEN** a user disables a ready plugin
- **THEN** the host stops the plugin, removes its contributions, and records it as disabled.

#### Scenario: Reload restarts a plugin

- **WHEN** a user reloads an enabled plugin
- **THEN** the host stops the current activation, discards its old contributions, and activates the current entry again.

#### Scenario: Remove stops and forgets a plugin

- **WHEN** a user removes an installed plugin
- **THEN** the host stops any active version if needed, removes its contributions and state, and the plugin no longer appears in host state.

### Requirement: Host updates installed plugins safely

Installing a directory whose manifest identifier already exists SHALL update that plugin's manifest and source path while preserving consent only for capabilities that remain granted. An enabled plugin with only previously granted capabilities may restart automatically; an update that adds ungranted capabilities MUST stop the old version and stop before activation.

#### Scenario: Update same capabilities reloads enabled plugin

- **WHEN** an enabled, ready plugin is updated from a directory with the same identifier and no newly requested ungranted capability
- **THEN** the old version stops, the new manifest is recorded, and the new version activates.

#### Scenario: Update adding a capability requires consent

- **WHEN** an enabled, ready plugin is updated with a newly requested capability that is not granted
- **THEN** the old version stops, contributions are removed, the new manifest is recorded, and the plugin is needs-consent until the capability is granted.

#### Scenario: Updating a disabled plugin keeps it disabled

- **WHEN** a disabled plugin is updated
- **THEN** its manifest and source path are updated and it remains disabled without activation.

### Requirement: Activation and cleanup are bounded and contained

The host SHALL bound activation and cleanup with configurable timeouts. An activation failure or timeout MUST leave the plugin not ready, roll back contributions registered during that activation, and report the failure. Cleanup failures or timeouts MUST NOT leave a plugin marked ready or prevent its contributions from being removed.

#### Scenario: Activation throws and is contained

- **WHEN** a server entry throws or rejects during activation after registering a contribution
- **THEN** the host marks that plugin failed, removes the partial contributions, reports the error, and leaves other plugins and the core unaffected.

#### Scenario: Activation times out

- **WHEN** a server entry does not settle activation within the configured timeout
- **THEN** the host marks the plugin failed, removes partial contributions, and reports a timeout failure.

#### Scenario: Cleanup failure does not leak contributions

- **WHEN** a plugin's cleanup throws or times out during disable, reload, remove, or host close
- **THEN** the host still removes all of that plugin's contributions and does not report the plugin as ready.

#### Scenario: Failed plugin can retry

- **WHEN** a failed plugin is enabled or reloaded after the cause is fixed
- **THEN** the host attempts activation again and can transition it to ready.

### Requirement: Failure of one plugin does not affect unrelated plugins

Plugin activation, cleanup, and contribution failures SHALL be scoped to the failing plugin. Other installed plugins SHALL retain their state and contributions.

#### Scenario: One plugin fails while another succeeds

- **WHEN** two plugins are enabled and one fails activation
- **THEN** the failing plugin is failed, the other plugin remains ready with its contributions intact, and the host remains usable.

### Requirement: Host creates and preserves per-plugin data directories

Before activating a plugin, the host SHALL create a data directory scoped to the plugin identifier under the configured data root and expose it in the plugin context. The directory MUST persist across disable, reload, and re-enable.

#### Scenario: Data directory exists during activation

- **WHEN** a plugin is activated
- **THEN** its context exposes an existing per-plugin directory, and files written there remain available after reloading the plugin.

### Requirement: Host state is observable via snapshot and subscription

The host SHALL expose a snapshot of installed plugins (identifier, name, version, status, requested/granted capabilities, and last error) and allow listeners to subscribe to state changes. Snapshots MUST be isolated from internal mutation, and one failing listener MUST NOT break host operations.

#### Scenario: State changes notify subscribers

- **WHEN** a plugin is installed, enabled, disabled, updated, fails activation, or is removed
- **THEN** subscribers are notified and a subsequent snapshot reflects the new state.

#### Scenario: Snapshot cannot mutate host state

- **WHEN** a caller modifies arrays or objects returned in a snapshot
- **THEN** subsequent host state and snapshots are unaffected.

#### Scenario: Host remains usable after listener error

- **WHEN** a subscribed listener throws during a state notification
- **THEN** the host reports the listener error and continues processing the operation and other listeners.

### Requirement: Host cleanup and shutdown are explicit

Closing the host SHALL stop all active plugins, run their cleanups with the configured timeout, remove all contributions, and reject later mutating operations with a stable host-closed error.

#### Scenario: Close stops active plugins

- **WHEN** the host is closed while plugins are ready
- **THEN** every active plugin is stopped and its cleanup invoked, contributions are removed, and subsequent install/enable/disable/reload/remove/consent operations fail with a host-closed error.

### Requirement: Host works with no plugins and no network

The host SHALL be usable with zero installed plugins and MUST NOT perform network access. All core behavior remains usable when no plugins are installed or enabled.

#### Scenario: Empty host

- **WHEN** the host starts with no installed plugins
- **THEN** its snapshot has an empty plugin list, subscriptions work, and closing succeeds.
