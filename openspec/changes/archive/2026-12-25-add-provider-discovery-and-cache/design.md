# Design

## Context

See [proposal](proposal.md) for motivation. Daemon provider configuration currently lives in a file-backed `ConfigStore`, built-in type declarations in `builtin-registry.ts`, and live status/catalog in the `ProviderRegistry` probe cache. Harness registrations return a catalog containing only the configured `settings.model`; probes run on explicit `testProvider`/`refreshCatalog` and lose their result on restart. `ProviderConfigField` declarations are validated server-side but are not part of the client protocol or snapshots. The client provider/Models work is planned in `add-llm-chat`; this change establishes the daemon catalog data and the client freshness/presentation layer it consumes.

Paseo v0.22.4 at pinned commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` is the reference for the user experience: `packages/app/src/data/providers-snapshot.ts` (content-hash snapshot cache), `packages/app/src/hooks/use-providers-snapshot.ts` (`refetch-stale`/`refetch-always`), `packages/app/src/data/provider-snapshot-cache.ts`, `packages/app/src/provider-settings/internal/discovered-models.ts` (keep last list while refreshing), `provider-models.tsx` (search, manual models, show/hide curation), `provider-settings-form.tsx` (declarative fields, secret presence), and `provider-selection/model-catalog.ts`/`provider-selection.ts` (provider-grouped rows and short labels). Adapt structure and interactions using Ophinion primitives/tokens/NativeWind; keep Apache-2.0 notices and modification headers per `.agents/skills/cross-platform-design-system/SKILL.md`; do not copy Paseo brand assets, remote-host/server IDs or installation/sign-in actions.

## Goals / Non-Goals

**Goals:** Provider status and model catalogs survive daemon restarts as stale-but-visible data; harness providers list their real models safely; clients can curate and search model catalogs; provider forms come from daemon metadata; refresh is explicit/bounded, coalesced and never turns a visible catalog into an empty screen.

**Non-Goals:** No network/offline sync cache in the client beyond what the daemon serves, no installation/update or sign-in automation, no provider marketplace/remote ACP catalog, no provider instances, no per-directory snapshot scopes, no tool permission UI.

## Decisions

### Persist stale provider snapshots in the daemon

Store a bounded non-secret cache in the daemon data directory (`llm/provider-cache.json` or equivalent under the existing LLM store), keyed by provider configuration id and a fingerprint of the provider type and non-secret settings. Each entry holds the last known status info, capabilities, catalog, and fetch/check timestamp; it contains no secrets, secret values, host paths, environment dumps or raw provider response bodies. Write atomically with bounded file/provider/model counts and string lengths; on startup ignore an invalid, oversized or unreadable cache and continue with an empty catalog, reporting the failure through the existing safe reporter. Changes to a provider's type or settings invalidate its entry.

Restored entries are projected with `catalog.stale: true` and their last known timestamp, preserving the last known status/data until a refresh succeeds. A failed refresh keeps the last known catalog and stale marker while the provider status/diagnostic reports the failure; a successful refresh replaces the snapshot and clears stale. The existing `ProviderCatalog` fields (`fetchedAt`, `stale`) carry freshness so clients need no parallel schema. Persist only after validation and only from sanitized snapshots.

### Harness model discovery reuses safe probe paths

Extend the harness adapter probe/catalog contract so a provider can return discovered models during the existing bounded probe. For `omp`, the adapter already invokes `omp models --json --no-extensions` for authentication probing; reuse that JSON result to build catalog entries instead of adding a second command. Other harness adapters discover through their supported non-interactive model listing where safe; otherwise they retain the configured default model. Discovery never sends a prompt, enables tools, runs the harness session, installs/updates the CLI or starts login; enforce time and output bounds and ignore malformed/oversized output safely.

The effective catalog is deterministic: discovered models first, deduplicated by id; manual entries merged; hidden ids excluded; the configured default model always represented once (hiding it is rejected rather than silently removing the default route option). Cache discovered models in the same persisted snapshot, so a failed refresh preserves the previous discovery.

### Add bounded manual models and visibility curation

Extend provider configuration with optional bounded model curation data: manual model entries (`id`, optional `label`, optional capabilities/metadata within the existing catalog bounds) and hidden model ids. Because the existing settings model is scalar-only and `config.json` rejects unknown provider keys, add explicit validated fields to the provider config document with schema version handling/migration and keep them in `ProviderConfig` snapshots (non-secret). A dedicated LLM command (`setProviderModels` or equivalent) updates curation without forcing the client to round-trip all settings; validation rejects blank/duplicate/over-bounds ids and hiding the active default, preserving the previous effective catalog on failure. Discovery data remains intact when hidden, so removing a hide rule restores the model.

### Expose provider type metadata from the registration layer

Add a read-only metadata command through the existing authenticated LLM command surface (or an equivalent provider-type sync resource) that returns registered provider types in stable order: type id, label and each declarative config field (`kind`, `key`, `label`, `description`, `placeholder`, `defaultValue`, `required`, `visibleWhen`, select `options`, number `min`/`max`, and secret markers). The registry validates definitions at registration, so the metadata is the same source used by `validateProviderConfigFields`; clients do not duplicate built-in field lists. Exclude secrets, environment, executable resolution details and internal adapter functions. Unknown types are omitted; malformed requests return a bounded structured error.

### Keep last-known data visible on the client

Consume the existing provider sync projection and filter it into a MobX catalog model (part of the LLM model planned by `add-llm-chat`). The model keeps the last non-empty catalog per provider while a refresh is in flight, derives stale/checked/busy labels from the snapshot and local action state, and clears all provider/catalog data when the daemon connection changes so one daemon's catalog cannot leak into another.

Because clients can also be remote from the daemon (for example a phone connecting to a home-server daemon over a secure `wss://` endpoint), reuse the existing `SyncPersistence` seam (`packages/client/src/sync/persistence.ts`) instead of adding a parallel cache protocol. `SyncPartition.hydrateAndStart` already loads persisted authoritative state, marks it `stale`, and restores the sync cursor for catch-up; overlays and optimistic state never reach persistence. Implement an async persistent adapter behind that interface (for example `@react-native-async-storage/async-storage` for Expo, with an in-memory test double), scoped by daemon identity and allowlisted to the LLM provider/catalog partitions for this change; keep other partitions memory-only so offline sync remains out of v1. Bound entries/bytes with oldest-first eviction, version the stored shape, serialize writes, and ignore/evict corrupt or unsupported entries. Persist only authoritative non-secret projections: provider snapshots, provider-type metadata and catalog curation; no secrets, runtime tokens, host paths or raw provider bodies. On startup or reconnect the hydrated snapshot is display-only (`stale`); live sync reconciles/replaces it, failed refreshes keep it, and provider edits, curation, refresh/test and chat submission remain disabled or fail safe while disconnected. Paseo's `provider-snapshot-cache.ts` remains the UX reference for bounded index/eviction and reconcile-on-startup; its separate content-hash cache is not copied because the daemon sync protocol and `SyncPersistence` own correctness here.

### Scope persistent cache by stable daemon identity

Add a stable random daemon identity persisted once in the daemon data directory (separate from PID, endpoint and runtime token) and include it in the runtime welcome or catalog metadata. Clients key persistent catalog cache entries by this identity; changing endpoint or rotating the token keeps the cached catalog usable, while a different identity resets/loads a separate scope. The identity is non-secret and contains no path or user data. When an older daemon exposes no identity, fall back to an in-memory connection-scoped cache and clear it on connection changes.

Opening Models or the model picker calls a coalesced `refreshIfStale` operation: at most one refresh per provider in flight; stale catalogs or catalogs older than the freshness window trigger one background refresh; repeated failures use bounded backoff; disconnected clients send no automatic refresh. An explicit refresh/test action always bypasses the throttle. Refresh results are folded from sync snapshots; the client never clears a visible catalog before the replacement arrives. Model rows group by provider and search over model id, label and provider label, retaining unavailable/stale markers.

### Render metadata-driven forms and model curation with the design system

Follow `.agents/skills/cross-platform-design-system/SKILL.md` and reuse the `redesign-chat-workspace` ports. Use only shared primitives (`ShellTopBar`, `Pane`, `Stack`, `Section`, `Inline`, `Text`, `Field`/`SearchField`, `SegmentedControl`/`Switch`/`ToggleRow`, `Button`, `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`, `ListDetail`, `PressRow`) and semantic tokens (`surface0`, `surface1`, `foreground`, `foregroundMuted`, `border`, `borderFocus`, `accent`, `onAccent`, `statusSuccess`, `statusWarning`, `statusDanger`). Model picker/list rows show provider grouping and search without losing selection; manual-model and hide/show controls live in provider detail/model list as Paseo's `provider-models.tsx` pattern adapted to Ophinion. Size through layout/density providers (28/32-unit pointer, at least 44-unit touch targets), support compact/wide layouts via `ListDetail`, wrap long model/provider labels and announce refresh/validation state beyond color.

## Risks / Trade-offs

- Persisted catalogs can be stale after a daemon restart; stale markers and status diagnostics must prevent presenting old data as freshly verified. Tasks still validate provider configuration at submission and fail explicitly if a provider is unavailable.
- Harness CLI output and versions vary; discovery must degrade to the configured default model/previous catalog and never run prompts, tools or login. `omp` discovery piggybacks on the existing auth probe command, which already lists models.
- Model curation expands the provider configuration schema and requires a config migration/version rule; bounded validation and rejection of default hiding keep routing safe.
- Background stale refresh can cause repeated harness probes on every picker open; coalescing, freshness window and backoff bound it, and disconnected clients do not schedule requests.
- The client persistent cache is replica display state and can be stale after long offline periods; identity scoping, stale marking, bounded eviction and live-sync reconciliation prevent cross-daemon leaks and must not be used to submit or mutate without a connection.
- Provider type metadata becomes a client contract; it must stay read-only, bounded and secret-free, and changes to declarative fields must remain compatible with form rendering.
- The shared connection/client model from `add-llm-chat` is a prerequisite; this change must not introduce a second desktop bridge session.
