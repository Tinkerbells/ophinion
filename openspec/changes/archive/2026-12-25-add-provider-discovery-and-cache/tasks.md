# Tasks

## 1. Daemon catalog persistence, discovery and metadata

- [x] 1.1 Add a bounded non-secret provider snapshot cache under the daemon LLM data directory: persist status, capabilities, catalog and timestamps keyed by provider id and a type/settings fingerprint; invalidate on config changes; write atomically and ignore corrupt/oversized files on startup. Restore persisted entries as stale catalog snapshots until a successful refresh, keep the last known catalog on failed refresh, and verify tests for restart preservation, failed refresh, corrupt/oversized cache, invalidation on settings change and absence of secrets/paths/raw bodies in the cache and sync projection.
- [x] 1.2 Extend the harness probe/catalog contract to discover real models during bounded probe/refresh; reuse the `omp` probe's existing `omp models --json --no-extensions` output, support other harnesses only where a safe non-interactive listing capability exists, merge the configured default once, and map missing executable/auth/malformed/oversized/timeout results to safe status/diagnostic while preserving the previous catalog. Verify adapter/registry tests with fake processes for success, duplicates, missing auth, missing executable, malformed/oversized output, timeout and no prompt/tool/auth mutation.
- [x] 1.3 Expose read-only provider type metadata from the registration layer through the authenticated LLM command/sync surface: stable-ordered types, labels and declarative config fields including defaults, required, `visibleWhen`, select options, number bounds and secret markers; validate field definitions at registration and keep the metadata authoritative for config validation. Verify tests for all built-in types including `omp`, field parity with validation, bounds/ordering, malformed requests, unknown types and no secrets/environment leakage.
- [x] 1.4 Add bounded manual model entries and hidden model ids to provider configuration with schema migration/validation and a dedicated LLM command to update curation; merge discovered and manual models without duplicate ids, exclude hidden ids, keep the configured default available and reject hiding it, blank/duplicate/oversized entries and invalid metadata while preserving the previous effective catalog. Verify config/store/registry/settings tests for add manual, hide/restore, duplicates, default hiding, bounds, persistence and sync snapshot updates.
- [x] 1.5 Add a stable non-secret daemon instance identity persisted once in the runtime data directory and expose it to clients (runtime welcome or catalog metadata), independent of endpoint, PID and token. Verify tests that the identity survives restart and endpoint changes, token rotation does not change it, malformed/missing identity falls back safely, and no secrets or host paths are exposed.

## 2. Client stale-while-revalidate and catalog UX

- [x] 2.1 Extend client LLM bindings for provider type metadata, model curation commands and refresh-if-stale support: derive stale/checked/busy state from snapshots, coalesce one refresh per provider, apply a freshness window and bounded backoff after failures, bypass the throttle on explicit refresh/test and send nothing while disconnected. Verify unit tests for stale classification, coalesced concurrent opens, backoff, explicit bypass, disconnected no-request and malformed metadata/catalog responses.
- [x] 2.2 Add/extend the app MobX LLM catalog model to keep the last non-empty catalog per provider while refresh runs, expose stale/checked/refreshing presentation and clear all provider/catalog state when the daemon connection changes. Verify unit tests for restart-stale display, refresh keeping rows, failed refresh keeping rows with safe diagnostic, daemon switch clearing state and no secrets in model state.
- [x] 2.3 Implement an AsyncStorage-backed `SyncPersistence` adapter (or equivalent injected storage) allowlisted to the LLM provider/catalog partitions and scoped by daemon identity: versioned stored shape, byte-bounded index/oldest-first eviction, serialized writes, corrupt/unsupported recovery, non-secret authoritative-only fields, and reuse of `SyncPartition` hydrate/stale/cursor catch-up with no offline mutations. Reference Paseo's `provider-snapshot-cache.ts` for bounded index/eviction and reconcile behavior, but do not add a parallel cache protocol. Verify unit tests for cold start with an unreachable remote daemon, cache update on live sync, failed refresh preservation, corrupt/oversized cache, cross-daemon isolation, token absence, stale cursor catch-up/gap snapshot and blocked mutations while disconnected.
- [x] 2.4 Update the Models destination, model picker and provider model list following the pinned Paseo reference and the cross-platform design-system skill: provider-grouped model search, stale/checked/refresh indicators, no empty flash during refresh, cached stale/disconnected display before live sync, manual model add and hide/show controls, and provider configuration forms generated from daemon metadata including `visibleWhen` and write-only secrets with presence-only display. Use shared primitives/tokens only. Verify unit/browser checks for search across providers, grouping, unavailable/stale selection, manual/curation validation, `omp` form fields, conditional visibility, secret non-disclosure, unknown type read-only state; verify compact (<600 units) and wide layouts, pointer (28/32-unit) and touch (44-unit) sizing, keyboard-only navigation, focus restoration and long labels.
- [x] 2.5 Record the Paseo reference paths/revision and any adapted files with Apache-2.0 notices and modification headers; update `docs/design.md` with catalog freshness, persistent cache, discovery, curation and metadata-form behavior, and verification limits. Verify Prettier and client/app typecheck.

## 3. Integrated verification

- [x] 3.1 Add unit/browser acceptance with a deterministic fake daemon and fake harness outputs covering stale catalog after restart, persistent cache on a cold start with an unreachable remote daemon, coalesced picker refresh, failed refresh preservation, model search/grouping, manual model add, hide/restore, metadata-driven `omp` form and daemon switch clearing; automated tests MUST make no external model requests.
- [x] 3.2 Manually smoke the real local `omp` provider and a remote-style connection: verify discovered models appear from `omp models --json --no-extensions`, survive a daemon restart as stale data, are shown from the client cache while the daemon is unreachable, refresh to a clean state, appear grouped/searchable in Models and the picker, and curated visibility persists. Record native keyboard/touch/screen-reader evidence as unverified where no target exists.
- [x] 3.3 Run `openspec validate add-provider-discovery-and-cache --strict` and `pnpm run ci`; record results and any pre-existing failures separately.

## Workflow follow-up

- Archive the change after review and verification are complete.

## Verification

Manual smoke on 2026-12-25 on the Linux host (real `omp` 19.8.14, isolated daemon data dir and
token, web export using the explicit session endpoint/token as the remote-style connection; no
public relay). No defects were found; no source changes were needed.

- Discovery: `omp models --json --no-extensions` returned 134 models in the interactive shell;
  the daemon probe with its sanitized env allowlist returned 36 models (the same listing without
  `OPENAI_API_KEY`, which `DEFAULT_HARNESS_ENV_ALLOWLIST` intentionally excludes). Models showed
  `Ready · 36 models` with the configured default model present.
- Grouping/search: provider detail search filtered by id; `All models` grouped under the provider
  and searched by model id/label/provider text; the model picker was provider-grouped, searchable
  and selected the slash-containing id `alibaba-token-plan/deepseek-v4.1-flash-1214`.
- Restart/stale/refresh: `llm/provider-cache.json` persisted the catalog with no token or
  executable path; daemon restart restored the snapshot as `Stale` with all 36 models and curation
  intact before refresh (client `refreshCatalog` held at the wire), then automatic and explicit
  Refresh returned `Ready` with stale cleared.
- Client cache/cold start: after provider sync and curation (hidden
  `alibaba-token-plan/glm-5.2`, manual `smoke-manual-model`), stopping the daemon and opening a
  new page showed the cached provider/catalog marked `Stale`/`Disconnected`, manual model present,
  hidden model absent, actions disabled, picker grouped/searchable with unavailable/stale
  reasons, zero service requests and only same-origin assets; token and executable path absent
  from DOM/storage.
- Curation: hide moved `GLM-5.2` to Hidden models; hiding the configured default was rejected
  with "The default model cannot be hidden."; manual model was added; hidden exclusion and manual
  model persisted across daemon restart; restoring the hidden model returned it to Models and
  picker.
- Unverified on this host: real `wss://` remote daemon/TLS cold start; native
  keyboard/touch/screen-reader evidence.

Final checks on 2026-12-25: `openspec validate add-provider-discovery-and-cache --strict` passed;
`pnpm run ci` passed (Prettier, ESLint, typecheck, build, 152 test files / 1556 tests, OpenSpec 18
passed). No pre-existing failures.
