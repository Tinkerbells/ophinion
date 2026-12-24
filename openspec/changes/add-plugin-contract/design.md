## Context

Milestone 1 delivered protocol/daemon/client sync infrastructure and a MobX consumer layer. `docs/direction.md` and `docs/system-design.md` establish plugins as trusted local extensions to the core, with explicit capabilities, contribution points, and no per-plugin app build. The repository has stub `plugin-sdk` and `plugin-host` packages, no daemon composition root, no WebSocket transport, and no UI primitives yet.

Paseo's plugin host (`/tmp/paseo-ref` @ `24017c51a4a9371c662b3b7636b79ee22b87f4ef`, Apache-2.0) validates manifest shape and runs server entries with lifecycle cleanup, but it also carries registry/git/npm/compiler/subprocess/capability/provider/UI machinery that is out of scope. This design takes the trust boundary and manifest/lifecycle lessons without importing those subsystems or copying Paseo source wholesale.

## Goals and non-goals

Goals:

- One typed plugin contract shared by authors, the daemon host, and later UI integrations.
- Explicit capability declarations and consent, including update-time consent when capabilities grow.
- Trusted local server plugins that register typed extension contributions and receive only granted core services.
- Bounded activation/cleanup, failure containment, deterministic host state, and testable seams.
- No network, no compiler, no new storage engine, and no coupling to Paseo's app/server stack.

Non-goals:

- Client bundle evaluation/rendering/native components/UI slots (UI design-system milestone).
- Plugin marketplace, remote acquisition, signing, auto-update, or build toolchain.
- Subprocess or OS sandbox isolation.
- Durable plugin registry storage.
- Plugin RPC/subscription wire protocol or automatic sync projection (a later daemon/composition integration; the host exposes snapshot + subscription so that adapter can be thin).
- Concrete learning-domain extension points or LLM/code providers.

## Package boundaries

### `@ophinion/protocol/plugin`

Owns stable wire-facing shapes that clients and plugins will share later:

- `PluginIdSchema`, `PluginCapabilitySchema` and the v1 core service catalog (`llm.generate`, `materials.extract`), `PluginStatusSchema`, `PluginErrorCodeSchema`, `PluginErrorInfoSchema`;
- `PluginDescriptorSchema` and `PluginHostSnapshotSchema`;
- zero-Zod descriptor types and Zod structural schemas, following the existing `protocol/sync` split.

No RPC message types or sync collection descriptor are added yet; there is no transport in this milestone.

### `@ophinion/plugin-sdk`

Owns the author-facing contract and depends only on `protocol` and `zod`:

- `manifest.ts`: `PLUGIN_MANIFEST_FILENAME = "ophinion-plugin.json"`, `PluginManifestSchema` (id, version, optional name/description, `requirements.ophinion` semver range, unique requested capabilities from the catalog, `entries.server` relative path, optional `entries.client` relative path), path-safety validation, inferred `PluginManifest` type.
- `extension-points.ts`: `defineExtensionPoint<T>(name)` returning an opaque typed token with a dot-qualified name; `PluginContribution<T>` shape (`pluginId`, `id`, `value`); contribution-id validation.
- `errors.ts`: `PluginError` class and `PluginErrorCode` union with stable codes; bounded error info conversion; no internal stack on status surfaces.
- `server.ts`: `PluginServerContext` (plugin id, data dir, granted capability set, `requireService<T>(capability)`, `contribute(point, id, value)` returning cleanup), `PluginCleanup`, `PluginServerEntry`/`activate` contract.
- `client.ts`: `PluginClientContext` / client entry type boundary reserving contribution + capability scoping for the UI milestone; no loader, no React/RN imports, no rendering.
- Tests: manifest validation, path safety, capability/error shape, extension point token, server/client contract type erasure, schema round-trips.

### `@ophinion/plugin-host`

Daemon-side host, depends on `protocol`, `plugin-sdk`, and `semver` (peer of Node runtime; no network/compiler):

- `manifest-loader.ts`: read `ophinion-plugin.json`, validate with `PluginManifestSchema`, check semver compatibility against injected host version using `semver.satisfies`, resolve entry paths inside the plugin directory, verify server entry exists and is a prebuilt `.js`/`.mjs` file.
- `entry-loader.ts`: the default `PluginEntryLoader` imports the resolved file URL with a file revision and verifies a named `activate` function. Node caches modules by URL. An unchanged entry activates again without creating a permanent module per restart. Ship a single prebuilt entry: changing a transitive dependency alone does not invalidate its URL.
- `extension-registry.ts`: each activation owns a `Map<extensionPointName, Map<contributionId, value>>`. Only ready activations are visible. Reads combine them in activation order, then registration order. Unregister callbacks retain their original registry, never a later activation.
- The host validates grants against the parsed manifest, keeps only still-requested grants on update and gates activation on complete consent. A valid partial grant leaves an enabled plugin waiting. Unknown or unrequested capabilities reject the whole grant operation.
- `host.ts`: lifecycle operations, snapshot/subscription, reporting and close. `runtime.ts` manages activation leases, timeouts, data directories and teardown. `packages/plugin-host/src/index.ts` exports host and types.
- Tests: host lifecycle and all scenarios in `specs/plugin-host/spec.md`, using temp directories and real `.mjs` entry fixtures plus injected service/loader/timer seams where determinism needs it.

Root package toolchain:

- `packages/plugin-sdk/package.json`, `packages/plugin-host/package.json`, and `packages/protocol/package.json` export maps point at `dist`, matching existing packages.
- Package `scripts`: `build` and `typecheck` via `tsc -b`; `tsconfig.json` extends root base with `composite`, `rootDir: src`, `outDir: dist`, `declaration`, and project references to dependencies. Only the Node host includes `ES2024.Promise` for `Promise.withResolvers` on Node 22.
- `semver` `7.8.6` is a dependency of `plugin-host`; `@types/semver` `7.8.0` is a root dev dependency. No other new runtime dependency.
- Root build/typecheck includes `packages/plugin-sdk` and `packages/plugin-host` alongside existing packages.
- Tests use Vitest; package source tests stay under `packages/*/src/**/*.test.ts`; root `pnpm run ci` remains the gate.

## Trust and loading model

Plugins are trusted local code. This milestone loads server entries in-process via a dynamic ESM import. It does not sandbox plugin code, does not promise protection from malicious plugins, and does not isolate daemon memory from plugin corruption. It does contain ordinary throws/rejections and lifecycle failures at host boundaries. A `PluginEntryLoader` seam keeps process isolation possible later without changing the contract; a subprocess host is explicitly deferred.

Manifest installation and enabling are distinct: installing records a plugin disabled and never executes its entry. Enabling requires all requested capabilities to be granted; otherwise the plugin enters `needs_consent` and no code runs. There is no implicit global plugin enable switch; with zero enabled plugins the host and core operate normally.

## Lifecycle state model

States are `disabled`, `needs_consent`, `starting`, `ready`, `failed`. A separate internal `desiredEnabled` flag records user intent across failure/consent transitions.

- Install: validate manifest + entry; new plugin -> `disabled`, no grants; update existing -> preserve grants intersected with still-requested capabilities; if it was active/enabled and all requested are granted, stop old then activate new; if any newly requested capability is ungranted, stop old, set `needs_consent`; if disabled, stay `disabled`.
- Enable: set desired enabled; if requested capabilities are not all granted -> `needs_consent`; else `starting` -> activate -> `ready` or `failed`.
- Disable: desired enabled false; if active, stop/cleanup; -> `disabled`.
- Reload: stop active; if desired enabled and consent complete -> activate; else `needs_consent`/`disabled` as appropriate.
- Grant capabilities: validate subset of requested + known catalog; merge; if plugin is `needs_consent` with desired enabled and all requested now granted -> activate.
- Revoke capability: remove from grants; if requested capability was granted and plugin is enabled/active -> stop and set `needs_consent`.
- Remove: stop if active; clear contributions/state; source directory untouched.
- Close: reject new mutating calls (`host_closed`), drain per-plugin operations, stop active plugins, remove contributions and clear listeners. Concurrent close callers await the same shutdown.

`starting` is visible in snapshots during activation. Re-entrant operations on the same plugin are serialized per plugin via a promise chain; a second operation waits for the in-flight operation to finish. This prevents concurrent enable/reload races without blocking unrelated plugins.

## Activation and cleanup

Activation reads the current entry, creates the per-plugin data directory (`dataRoot/<pluginId>`), builds a context bound to that activation token, and calls `activate(context)` through a timeout race. Contributions registered during activation are tracked against the activation token. If activation resolves with a cleanup function, it is stored; if it throws, rejects, or times out, all contributions from that token are removed, any cleanup that still becomes available from a late resolution is invoked best-effort, the plugin becomes `failed` with a stable code, and the diagnostic error is sent to the injected error reporter. `starting` prevents duplicate activation.

Cleanup is invoked exactly once per successful activation, bounded by a cleanup timeout. Cleanup errors/timeouts are reported, but the host still removes all contributions and transitions out of `ready`; cleanup failure does not prevent disable/reload/remove/close. The context becomes inert after its activation stops: further contribution calls fail so a stale plugin cannot mutate the registry.

Per-plugin operations are serialized; listener notifications are synchronous after state commits, with listener exceptions caught and reported through the error seam so one bad observer cannot abort host operations. Snapshots are freshly constructed immutable copies (new arrays, capability arrays, error objects), never internal maps.

## Extension points and capability-gated services

Extension points are generic typed tokens, not a domain registry. A plugin receives `contribute(point, id, value)` and must register during activation; the returned cleanup unregisters only that contribution. Duplicate `(point, pluginId, id)` fails without replacing the first. Reads return `PluginContribution<T>[]` in registration order; a plugin stop removes all of its contributions. The host does not define concrete learning extension points; future domain packages call `defineExtensionPoint` and read contributions from the host.

Core services are injected into the host constructor as a map from capability ID to a service handle. `requireService<T>(capability)` checks the activation's private grants, then the injected map, returning the handle or throwing a `PluginError` (`capability_not_granted` / `service_unavailable`). Generation does not grant model tool access. Document extraction is a separate capability; exercise code execution is outside v1. The daemon must enforce permission policy on each sensitive call, including through retained handles. This milestone provides neither service.

## Data structures and pattern decisions

- **Maps** for installed plugins, per-activation extension points, per-plugin operation chains and ready activations. A **Set** tracks grants. Descriptors and errors are plain objects with copied arrays at read boundaries. No `Array.shift()/unshift()` in hot paths.
- **Strategy** for the entry loader (native ESM or an injected loader); **Adapter** between the on-disk entry and context; **Observer** for host snapshot subscribers. State transitions live in the host, without a separate class for each state. Tests control native timers with Vitest.
- **Refactoring**: Paseo's `PluginService`/`Runtime`/manifest code mixes registry, compiler, subprocess, provider, and app concerns (Large Class/Feature Envy). Ophinion splits manifest validation, entry loading, contribution registry, capability policy, and host orchestration into small modules; error codes are a union rather than free strings (Primitive Obsession); lifecycle operations return descriptors and report through a seam rather than throwing/catching everywhere.
- **Error handling**: programmer/host invariant violations throw `PluginError` with stable codes; operational failures (activation, cleanup, manifest/version/entry validation, consent) map to stable codes and `PluginErrorInfo` in state, with detailed diagnostics only through the injected error reporter. Unknown thrown values are normalized without stack traces in descriptors. No silent catches. All async host operations either resolve with a descriptor/void or reject with a `PluginError`.
- **Concurrency/cleanup**: per-plugin promise chains serialize lifecycle; host `close()` awaits active chains and stops plugins. Stopping removes the activation before invoking cleanup, so a second stop cannot repeat it. Timeouts clear when the operation settles.

## Error taxonomy

The protocol owns one catalog of status and error codes. Invalid installations and invalid grants reject the operation without changing the existing record. Missing consent is a waiting state, not a transient failure. Activation failures produce a failed descriptor; cleanup and listener errors are diagnostic only. Unexpected exception text stays out of the public descriptor.

## Testing strategy

- Protocol tests validate schemas with valid/invalid/unknown/malformed variants and descriptor/snapshot isolation.
- SDK tests cover manifest/path/capability/extension/error contracts without Node filesystem or UI imports.
- Host tests use temporary plugin directories with real `.mjs` server entries, injected loaders and services, and fake timers. They cover install/update/remove, consent grant/revoke/update diff, enable/disable/reload, activation failure/rollback/timeout, cleanup failure/timeout, contribution ordering/duplicate/removal, capability service gating, data-dir persistence, snapshot isolation, listener failure, concurrent operation serialization, empty host, and close.
- Edge cases from `specs/plugin-contract/spec.md` and `specs/plugin-host/spec.md` are explicit test cases; tests assert observable behavior, not source text or wiring.
- Verification: per-package `typecheck`, targeted `vitest run packages/...`, root `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run openspec:validate`, and final `pnpm run ci`.

## License and provenance

No Paseo source file is copied verbatim in this change; the manifest compatibility/entry path validation and lifecycle semantics are informed by Paseo. Any file that substantially adapts Paseo code must include the Apache-2.0 header with a modification notice, and `THIRD_PARTY_NOTICES.md` must list it under the pinned commit. `ophinion-plugin.json` replaces `paseo-plugin.json`; Paseo branding, icon/media fields, registry/config providers, and app UI fields are omitted.

## Risks

- In-process trusted plugins can crash or block the daemon (infinite loops, `process.exit`, fatal native errors). Accepted for this milestone because plugins are trusted and no sandbox is promised; `PluginEntryLoader` is the seam for later subprocess isolation.
- Activation timeout cannot cancel arbitrary plugin JavaScript; late resolution cleanup is best-effort, and an infinite synchronous loop still blocks the event loop. Tests cover async timeouts; documented limitation.
- Plugin host state is in memory; restart loses installation/consent. Durable config and storage belong to a later daemon storage integration; host API is structured so persistence can wrap snapshots/operations.
- No wire/sync exposure yet; client plugin management and UI slots wait for the UI milestone. The local `getSnapshot`/`subscribe` seam is intentionally the future sync-source boundary.
- Semver compatibility checks depend on the injected host version; the daemon composition root must pass its real version later.
- Listener errors and cleanup errors are reported through an injected seam; callers that omit it get a default reporter, so production composition should wire logging.
