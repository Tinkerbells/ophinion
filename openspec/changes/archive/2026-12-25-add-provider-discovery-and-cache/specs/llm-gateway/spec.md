# Spec Delta

## ADDED Requirements

### Requirement: Persisted provider catalog snapshots

The daemon SHALL persist bounded non-secret last-known status and model catalog snapshots for configured providers across restarts. A restored snapshot MUST be marked stale and shown until a successful refresh replaces it; a failed refresh MUST preserve the last known catalog with a safe diagnostic. Secrets, raw provider bodies and host paths MUST NOT be persisted in the snapshot.

#### Scenario: Restart preserves the last catalog

- **WHEN** an enabled provider has a known model catalog and the daemon restarts
- **THEN** the provider is visible with its last known status and catalog marked stale before any probe runs, instead of appearing unreachable with an empty catalog

#### Scenario: Failed refresh preserves last known catalog

- **WHEN** a provider refresh fails after a previous successful catalog discovery
- **THEN** the provider keeps the previous catalog marked stale, reports a bounded safe diagnostic and does not present an empty catalog

#### Scenario: Corrupt or oversized cache is ignored safely

- **WHEN** persisted provider catalog data is corrupt, incomplete or beyond the configured bound on startup
- **THEN** the daemon starts normally, ignores the unusable cache and does not fail provider configuration loading

#### Scenario: Persisted snapshots contain no secrets

- **WHEN** a provider snapshot is persisted or restored
- **THEN** it contains no API keys, runtime tokens, host paths or raw provider response bodies, only non-secret status, diagnostic, capabilities and model metadata

### Requirement: Real harness model discovery

Built-in harness providers, including `omp`, SHALL discover their model catalog through the harness's safe non-interactive model-listing capability on explicit or bounded background refresh. Discovery MUST NOT send prompts, enable tools or mutate harness auth or session state, and MUST be bounded in time and output.

#### Scenario: `omp` discovers its models

- **WHEN** a configured `omp` provider is refreshed and its CLI lists models successfully
- **THEN** the provider catalog contains the discovered models with ids, labels and available metadata, and includes the configured default model once

#### Scenario: Unauthenticated or missing harness

- **WHEN** the harness executable is missing, reports no authenticated models or returns unsupported output
- **THEN** the provider reports `not_installed` or `unauthenticated` with a safe diagnostic, keeps any previous catalog and does not start installation or sign-in

#### Scenario: Discovery is bounded and harmless

- **WHEN** model listing times out, emits oversized or malformed output or fails
- **THEN** the probe completes within its bounds, does not crash the daemon, does not run a prompt or tools, and reports a safe failure while preserving the previous catalog

### Requirement: Manual models and catalog curation

Provider configuration SHALL allow bounded manual model entries and hiding discovered model ids. The effective catalog MUST merge discovered and manual models without duplicate ids, exclude hidden models and keep the configured default model available. Invalid manual entries or hiding the active default MUST be rejected with a safe field error.

#### Scenario: Add a manual model

- **WHEN** a learner saves a valid manual model entry for a provider
- **THEN** the effective catalog shows the manual model alongside discovered models and the entry is available for selection

#### Scenario: Hide and restore a model

- **WHEN** a learner hides a discovered model and later removes the hide rule
- **THEN** the model disappears from selection and returns to the effective catalog without removing discovery data

#### Scenario: Reject duplicate, blank or default-hiding entries

- **WHEN** a learner saves a blank manual id, a duplicate id or tries to hide the configured default model
- **THEN** the change is rejected with a safe field explanation and the previous effective catalog remains in effect

### Requirement: Provider type metadata exposure

The daemon SHALL expose read-only metadata for every registered provider type: type id, label and declarative configuration fields including kind, key, label, description, placeholder, default, required, visibility rules, select options, number bounds and secret markers. Metadata MUST be ordered, bounded, secret-free and available to authenticated clients.

#### Scenario: Built-in provider metadata is available

- **WHEN** an authenticated client requests provider type metadata
- **THEN** it receives the registered built-in types, including `omp` with its command, model, timeout, host-consent and mode fields and select options

#### Scenario: Metadata matches validation

- **WHEN** a client renders and submits a provider configuration from metadata
- **THEN** the same required fields, defaults, visibility rules, options and bounds are enforced by daemon validation

#### Scenario: Unknown or malformed metadata request

- **WHEN** a client sends a malformed metadata request or requests a type that is not registered
- **THEN** the request is rejected safely or the unknown type is omitted without exposing internal errors, secrets or environment values

### Requirement: Stable daemon identity for catalog scoping

The daemon SHALL expose a stable non-secret instance identity that survives restarts and is independent of endpoint, PID and runtime token. Clients SHALL use this identity to scope persistent catalog caches; the identity MUST NOT contain secrets, host paths or user data.

#### Scenario: Identity survives restart and endpoint change

- **WHEN** the same daemon data directory restarts or is reached through a different endpoint
- **THEN** the exposed identity is unchanged and a client can reuse its cached catalog for that daemon

#### Scenario: Token rotation does not change identity

- **WHEN** the runtime token changes while the daemon data directory remains the same
- **THEN** the catalog identity remains stable and no token value is derived into or stored with it

#### Scenario: Missing or changed identity resets cache scope

- **WHEN** a client connects to a daemon with a different identity or one that exposes no usable identity
- **THEN** cache entries do not cross daemon identities and the active catalog view resets safely
