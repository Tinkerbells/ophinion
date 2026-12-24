## Why

[Plugin-first in the product direction](../../../docs/direction.md#plugin-first) calls for first-party and third-party features to share one contract. A local host lets authors extend the learning loop while the core retains control of the journal, scheduling and access to sensitive services.

## What Changes

- Add shared plugin wire-facing schemas and types in `@ophinion/protocol/plugin`: plugin identifiers, the v1 capability catalog, plugin status, descriptor/snapshot shapes, and structured error information. No transport or RPC messages in this change.
- Add `@ophinion/plugin-sdk` with the shared plugin author contract: `ophinion-plugin.json` manifest (identity, semver compatibility, explicit requested capabilities, relative entry paths), typed extension-point tokens, server entry context and cleanup contract, client entry type boundary, and stable `PluginError` codes.
- Add `@ophinion/plugin-host` for the daemon: install/update/remove local directory plugins, enable/disable/reload lifecycle, explicit capability consent (grant/revoke, re-consent when an update adds capabilities), in-process loading of prebuilt JavaScript server entries, extension contribution registration/removal, capability-gated access to injected core services, activation/deactivation timeouts, failure isolation and reporting, per-plugin data directories, and restartable snapshot/subscription state. Host state is in memory behind the host API; durable storage is deferred.
- Define the extension-point mechanism without defining concrete learning-domain extension points. Core modules and future domain packages define their own typed points; plugins contribute through the host.
- Record the trusted, non-sandboxed model explicitly: server plugins run in-process in this milestone, failures are contained at activation/cleanup boundaries, and subprocess isolation is a later host concern.

Out of scope for this change:

- client plugin loading, native component rendering, UI slots/primitives, and the UI design system;
- plugin marketplace/registry, npm/git acquisition, signing, auto-update, and remote installation;
- plugin build/transpilation; server entries are prebuilt JavaScript modules;
- subprocess/OS sandboxing and crash isolation of the daemon process;
- plugin RPC/subscription wire transport and client-visible plugin management via sync;
- durable plugin installation state;
- concrete LLM/code-execution providers, learning-domain generators/materials/exercise types/session modes/statistics/chat integrations, and any Paseo relay/multi-host/accounts/terminals/worktrees/agent-provider features.

## Capabilities

### New Capabilities

- `plugin-contract`: the stable author-facing manifest, capability declaration and consent model, extension-point token/contribution contract, server and client entry boundaries, and structured plugin errors.
- `plugin-host`: daemon-side installation and lifecycle of trusted local server plugins, explicit capability enforcement, extension contribution management, failure containment, and observable host state.

### Modified Capabilities

None. The sync foundation is not changed.

## Impact

- Affected packages: `@ophinion/protocol` (new `./plugin` export), new `@ophinion/plugin-sdk`, new `@ophinion/plugin-host`; root build/typecheck scripts, workspace lockfile, and dependency metadata.
- Affected contracts: new plugin manifest and host API; existing sync/daemon/client APIs remain unchanged.
- Provenance: concepts and some validation semantics are informed by Paseo's plugin host (`/tmp/paseo-ref` at `24017c51a4a9371c662b3b7636b79ee22b87f4ef`), but this change is an original, smaller Ophinion implementation. Any file adapted from Paseo must carry the Apache-2.0 modification header and be listed in `THIRD_PARTY_NOTICES.md`; no Paseo brand assets or subsystems are copied.
- Operational: initial installation records a disabled plugin without executing it. Enabling or updating an enabled plugin runs trusted code in the daemon only after all requested capabilities have consent. Ordinary activation and cleanup failures are isolated from unrelated plugins.
