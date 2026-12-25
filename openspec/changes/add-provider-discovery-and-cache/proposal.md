# Proposal

## Why

Configured providers currently lose their status and model catalog when the daemon restarts, harness providers such as `omp` expose only the single configured default model instead of the models the harness can run, and clients cannot read the daemon's declarative provider-type metadata to generate configuration forms. This makes provider setup and model selection much less direct than the Paseo reference the learner already knows. The same gaps hurt a thin remote client (for example a phone connected over a secure `wss://` endpoint to a daemon on a home server): a cold start or an unreachable daemon shows empty provider/model state instead of the last known catalog. This conflicts with [`docs/direction.md`](../../../docs/direction.md#v1-scope) ("a core LLM gateway with user-configured providers (model APIs, local inference and CLI agent harnesses)") and the thin-client requirement in [`docs/direction.md`](../../../docs/direction.md#client-and-synchronization).

## What Changes

- The daemon persists a bounded last-known non-secret snapshot of each configured provider's status and model catalog across restarts, serves it as stale while revalidating, and preserves it when a refresh fails. Secrets, raw provider bodies and host paths are never cached.
- Built-in harness providers (including `omp`) discover their real model catalogs through safe non-interactive model-listing capabilities during explicit or bounded background refresh, without sending prompts, enabling tools or changing harness auth/session state.
- Provider configurations may add manual model entries and hide or show discovered models; the effective catalog merges these with discovered models, removes duplicates and keeps the configured default model available.
- The daemon exposes read-only metadata for registered provider types (type id, label and declarative configuration fields, options, defaults, visibility rules and secret markers) to authenticated clients, so form fields are not hardcoded in the app.
- The client keeps last-known provider catalogs visible in Models and the model picker while a refresh is running, marks stale data, triggers at most one coalesced stale refresh when Models or the picker opens, shows checked/refresh state and backs off after failures. Model lists are grouped by provider and searchable.
- The client keeps a bounded, secret-free persistent cache of last-known provider snapshots and catalogs keyed by daemon identity, so a remote or restarted client shows the previous providers and models immediately while disconnected or reconnecting, and reconciles with live sync when the connection returns.
- Provider forms render from daemon metadata, including conditional field visibility and write-only secrets with presence-only display.

## Capabilities

### New Capabilities

- `provider-catalog`: Client-facing freshness and presentation of provider catalogs and model lists: stale-while-revalidate catalogs, coalesced refresh on open, search/group/manual/curation behavior, and metadata-driven configuration forms.

### Modified Capabilities

- `llm-gateway`: Persisted provider status/catalog snapshots, real harness model discovery, manual model entries and visibility curation, and read-only provider-type metadata exposure.

## Impact

Affects the daemon provider registry, provider config store, built-in harness adapters, sync projections and LLM command surface; client LLM bindings, Models/chat provider and model pickers; tests and `docs/design.md`. The change builds on the provider management and chat surface planned by `add-llm-chat` and does not change the learning journal, plugin contract or sync engine.

Out of scope: installing or updating harness executables, interactive sign-in flows, a marketplace or remote ACP provider catalog, provider instances/duplication, per-directory snapshot scopes, offline write sync or queued actions, credential persistence, relay/E2EE/pairing, provider brand assets/glyphs, and tool/permission UI. Remote daemons remain user-managed secure endpoints; the cache is read-only display state, not an offline source of truth.
