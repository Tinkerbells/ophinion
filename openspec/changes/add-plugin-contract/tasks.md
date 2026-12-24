## 1. Orchestrator: package and planning setup

- [x] 1.1 Create the `add-plugin-contract` OpenSpec proposal, specs, design, and tasks (orchestrator).
- [x] 1.2 Add package manifests, `tsconfig.json` project references, export maps, and root build/typecheck script entries for `packages/plugin-sdk` and `packages/plugin-host`; add `semver`/`@types/semver`; update lockfile (orchestrator only).
- [x] 1.3 Confirm existing sync packages remain unchanged and baseline checks are understood.

## 2. Plugin contract (`@ophinion/protocol/plugin` + `@ophinion/plugin-sdk`)

- [x] 2.1 Add protocol plugin descriptor/error/capability/status schemas and types: `packages/protocol/src/plugin/{descriptor,schemas,index}.ts`; export `./plugin`; tests for valid/invalid/malformed/unknown variants (protocol subagent).
- [x] 2.2 Add SDK manifest schema, path-safety validation, capability catalog re-exports, extension-point tokens/contributions, stable `PluginError`, and server/client context contract types under `packages/plugin-sdk/src/**`; tests for manifest/path/capability/extension/error contracts (contract subagent).
- [x] 2.3 Record any Paseo-adapted file headers/provenance in `THIRD_PARTY_NOTICES.md` if adaptation occurs (orchestrator).

## 3. Plugin host (`@ophinion/plugin-host`)

- [x] 3.1 Implement manifest/entry loaders and compatibility/path checks (host subagent).
- [x] 3.2 Implement contribution registry, capability/consent policy, capability-gated service access, and per-plugin data directories (host subagent).
- [x] 3.3 Implement `PluginHost` lifecycle: install/update/remove, enable/disable/reload, grant/revoke consent, per-plugin serialization, activation/cleanup timeouts, failure rollback/reporting, snapshot/subscription, close (host subagent).
- [x] 3.4 Add host tests covering every scenario in `specs/plugin-contract/spec.md` and `specs/plugin-host/spec.md`, including real temp-directory `.mjs` entries and injected failure/timer seams (host subagent).

## 4. Review and integration

- [x] 4.1 Read-only reviewer checks diff against specs/design, capability consent/update semantics, failure containment, data structures/patterns, error classification, license/provenance, no scope creep, no tautological tests (reviewer).
- [x] 4.2 Resolve review findings or report accepted risks with rationale (orchestrator).
- [x] 4.3 Run targeted package typechecks/tests and edge cases after the last edit; then `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run openspec:validate`, and final `pnpm run ci` (orchestrator).
- [ ] 4.4 Commit verified work with conventional commits and push to the configured remote (orchestrator).

## Verification checklist (after last edit)

- [x] Empty host snapshot/subscription/close; install invalid manifest/unsafe path/unknown capability/incompatible version.
- [x] Install does not execute; enable without consent enters `needs_consent`; partial grant waits; full grant activates; unknown or unrequested grant rejected; revoke stops.
- [x] Update same capabilities reloads; update adding capability stops old and waits for consent; update disabled stays disabled.
- [x] Enable/disable/reload/remove/cleanup-once; missing `activate` export rejected; contributions registered/removed/duplicate rejected.
- [x] Activation throw/reject/timeout rolls back contributions and reports; cleanup throw/timeout still removes contributions; failed plugin retries.
- [x] Capability service gated by grant and availability; data dir created and persists; snapshot isolated; listener throw contained.
- [x] One plugin failure does not affect another; concurrent operations serialized; close stops plugins and rejects later mutations.
- [x] `pnpm run ci` green; no Paseo brand assets; provenance complete.
