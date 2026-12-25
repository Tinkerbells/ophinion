# plugin-contract Specification

## Purpose

Defines the author-facing plugin manifest, capability declaration and consent boundary, extension-point contribution contract, server and client entry surfaces, and stable plugin errors.

## Requirements

### Requirement: Plugin manifest declares identity, compatibility, and capabilities

A plugin SHALL be described by an `ophinion-plugin.json` manifest containing a unique identifier, a semantic version, an Ophinion compatibility range, an explicit list of requested capabilities, and a relative server entry path. Identifiers MUST match `^[a-z][a-z0-9-]*$`, capabilities MUST come only from the supported catalog, and entry paths MUST be relative paths that stay inside the plugin directory.

#### Scenario: Valid manifest is accepted

- **WHEN** a directory contains a manifest with a valid identifier, semantic version, compatible requirement range, known unique capabilities, and a relative server entry path inside the directory
- **THEN** the manifest is accepted as a plugin description.

#### Scenario: Invalid identity or capability is rejected

- **WHEN** a manifest uses an invalid identifier, an unknown capability, or duplicate capabilities
- **THEN** validation fails with a stable invalid-manifest or unsupported-capability error and the plugin is not installed.

#### Scenario: Unsafe entry path is rejected

- **WHEN** a manifest entry path is absolute, contains `..`, or resolves outside the plugin directory
- **THEN** validation fails and the plugin is not installed.

#### Scenario: Incompatible Ophinion version is rejected

- **WHEN** the host version does not satisfy the manifest's Ophinion compatibility range
- **THEN** installation fails with an incompatible-version error and the plugin is not installed.

### Requirement: Capabilities are explicitly declared and individually consented

A plugin MUST declare every capability it requests; the host SHALL grant capabilities only after an explicit consent action, and only a subset of the capabilities the installed manifest requests. A plugin MUST NOT be activated while any requested capability lacks consent.

#### Scenario: Install does not grant or imply consent

- **WHEN** a plugin requesting capabilities is installed
- **THEN** the plugin is present but disabled and receives no granted capabilities until consent is explicitly granted.

#### Scenario: Enabling without consent requires consent

- **WHEN** a user enables an installed, disabled plugin whose requested capabilities are not all granted
- **THEN** the host records the plugin as needs-consent, does not load its server entry, and does not execute plugin code.

#### Scenario: Granting all requested capabilities activates an enabled plugin

- **WHEN** a plugin is in needs-consent and the user grants every capability its manifest requests
- **THEN** the host activates the plugin and records it as ready if activation succeeds.

#### Scenario: A partial grant leaves the plugin waiting

- **WHEN** a user grants only some of the capabilities requested by an enabled plugin awaiting consent
- **THEN** the host records only those grants and does not execute the entry.

#### Scenario: Unrequested or unknown capability grant is rejected

- **WHEN** a consent action includes a capability the manifest does not request or a capability outside the supported catalog
- **THEN** the action fails and the previously granted set is unchanged.

#### Scenario: Revoking a requested capability stops the plugin

- **WHEN** a user revokes a capability that a ready plugin requested and was granted
- **THEN** the host stops the plugin, removes its contributions, and records it as needs-consent.

### Requirement: Plugin updates that add capabilities require renewed consent

Updating an installed plugin SHALL compare the new manifest's requested capabilities with the previously granted set. If the update requests any capability that is not already granted, the host MUST stop the previous version and MUST NOT activate the new version until consent is granted.

#### Scenario: Update adding a capability stops the old version

- **WHEN** an enabled, ready plugin is updated to a manifest that requests a capability not previously granted
- **THEN** the old version is stopped, its contributions are removed, and the plugin enters needs-consent.

#### Scenario: Update without new capabilities keeps consent

- **WHEN** an enabled, ready plugin is updated to a manifest whose requested capabilities are all already granted
- **THEN** the new version is activated and remains ready if activation succeeds.

### Requirement: Extension points are typed contribution slots

The plugin contract SHALL provide typed extension-point tokens that core modules and plugins use to register and read contributions. Contributions MUST be scoped to the contributing plugin and a contribution identifier unique within that plugin and extension point.

#### Scenario: Activation registers a contribution

- **WHEN** an activating plugin registers a contribution under an extension point with a valid identifier
- **THEN** consumers reading that extension point receive the contribution tagged with the plugin identifier, and can remove it through the returned cleanup.

#### Scenario: Duplicate contribution identifier is rejected

- **WHEN** a plugin tries to register two contributions with the same identifier on the same extension point
- **THEN** the duplicate registration fails and the first contribution remains valid.

#### Scenario: Stopping a plugin removes its contributions

- **WHEN** a ready plugin is disabled, removed, or fails during activation after registering contributions
- **THEN** all contributions registered by that plugin are removed from their extension points.

### Requirement: Server entries activate with a scoped context and optional cleanup

A server entry SHALL export an `activate` function that receives a context with the plugin identifier, a per-plugin data directory, the granted capability set, contribution registration, and capability-gated service access, and MAY return a cleanup function. Activation and cleanup may be synchronous or asynchronous.

#### Scenario: Successful activation

- **WHEN** a server entry's `activate` resolves without error
- **THEN** the plugin is ready, its registered contributions are available, and any returned cleanup is retained for deactivation.

#### Scenario: Missing activation export is rejected

- **WHEN** a server entry does not export a callable `activate` function
- **THEN** activation fails with an invalid-entry error and the plugin is not ready.

#### Scenario: Cleanup runs once on deactivation

- **WHEN** a ready plugin with a cleanup function is disabled, reloaded, removed, or the host closes
- **THEN** the host invokes that cleanup once and removes the plugin's contributions regardless of whether cleanup succeeds.

### Requirement: Core services are reachable only through granted capabilities

A plugin server context SHALL expose injected core services only by capability. Requesting a service MUST fail when the plugin was not granted that capability or when no service is registered for it.

#### Scenario: Granted service is returned

- **WHEN** an active plugin was granted a capability and the host has a service registered for that capability
- **THEN** the plugin can obtain that service through its context.

#### Scenario: Ungranted or unavailable service is refused

- **WHEN** a plugin requests a service for a capability it was not granted, or for a granted capability with no registered service
- **THEN** the request fails with a stable capability-not-granted or service-unavailable error.

### Requirement: Client entry boundary is declared but not executed in this milestone

The manifest MAY declare a relative client entry path, and the plugin contract SHALL reserve a client context and entry boundary for later UI integration. Installing a plugin MUST NOT load or execute its client entry in this milestone, and no UI rendering contract is introduced.

#### Scenario: Client entry path is validated without execution

- **WHEN** a valid manifest declares a client entry path
- **THEN** manifest validation checks the path shape, and installation does not import or run that entry.

### Requirement: Plugin failures use stable structured errors

Plugin operations and status records SHALL expose failures with a stable error code and a human-readable message, keeping internal diagnostic details out of the descriptor. Unexpected exceptions MUST be mapped to a stable activation or host error code and reported through the host's error-reporting seam rather than swallowed.

#### Scenario: Activation exception becomes a stable failure

- **WHEN** a server entry throws or rejects during activation
- **THEN** the host records the plugin as failed with a stable activation failure code and a bounded message, and reports the diagnostic error to its error-reporting seam.

#### Scenario: Error code is separated from message

- **WHEN** a consumer reads a plugin failure from host state
- **THEN** it receives a machine-readable error code and a separate human-readable message, without a stack trace.

### Requirement: Server activation retirement notification

Each server activation SHALL receive an independent lifetime notification that fires once on retirement before cleanup. Existing plugins that ignore it MUST retain bounded activation and cleanup behavior.

#### Scenario: Activation timeout

- **WHEN** activation exceeds its deadline while waiting for work
- **THEN** the plugin can stop waiting, late contributions remain invisible and any late cleanup runs once

#### Scenario: Replacement activation

- **WHEN** a plugin is disabled and started again or reloaded
- **THEN** retiring the old activation does not cancel its replacement

#### Scenario: Shutdown

- **WHEN** the host closes with active plugins
- **THEN** each activation receives retirement before its cleanup and unrelated cleanup failures cannot suppress it
