# Design

## Context

See [proposal](proposal.md) for motivation. The daemon already has the complete LLM gateway: configured providers and harness adapters (including `omp`), routing, durable task records, budgets, cancellation and sync projections for providers/routing/recovery. Its command router already handles `getTask` and `cancelTask` but not `submitTask`, and `TaskSubmitRequest` has no way to choose a route. The app shell already owns drafts, per-session model selections, transcript rendering, Stop and retry, but it runs on `UnavailableWorkspaceSource`; the Models screen is static. The settings router already has provider CRUD, secrets, provider test/catalog refresh, routing and caller grants, and clients already have `LlmSettingsClient` plus synced provider, routing and permission stores.

`add-desktop-learning-connection` and `add-graph-editing-and-diagnostics` plan one shared authenticated connection per window (desktop bridge, or explicit session-only endpoint/token on web/native). This change consumes that connection seam for the LLM stores and chat source rather than opening its own daemon session.

## Goals / Non-Goals

**Goals:** One connected chat path from the shell to the daemon gateway for configured providers such as `omp`; real provider/model discovery and per-session model route selection; cancellation and safe failures; a usable Models destination for provider configuration and default routing; tests that run without external model calls.

**Non-Goals:** No token streaming, no chat-history persistence or daemon chat-session store, no tool execution or permission UI, no MCP/web/plugin configuration UI, no chat attachments sent to providers, no extraction of chat into concepts/questions, no automatic provider install/login, no new connection source beyond the shared seam.

## Decisions

### Extend the existing LLM command path for runtime task access

Reuse the authenticated `llm.settings.request` path (which already exposes `getTask` and `cancelTask`) and add `submitTask`. The daemon settings handler forwards to `gateway.submitTask` with the local runtime caller identity, so task validation, idempotency, routing, budgets, persistence and `llm.generate` grant checks stay in the gateway. `submitTask` remains admin-only at the settings layer; task queries and cancellation keep owner/admin checks. Runtime access does not imply tool grants.

A dedicated runtime task message type was considered; it would add a second command dispatcher and client host method without changing observable behavior. For a single local user and local command surface, extending the existing path is smaller and keeps one authenticated command route. If a later plugin or remote client needs streamed task events, a dedicated task protocol can wrap the same gateway methods.

The local runtime caller has no generation grant by default. Models shows a missing-access state with an explicit "Allow chat" action backed by the existing `setGrant` command for that local caller; no code path grants generation automatically. The grant is persisted by the existing grant store.

### Poll task status; do not add streaming yet

After `submitTask` returns a task id, the client waits for a terminal task record by polling `getTask` with a short bounded interval and backoff (starting around 250 ms, capped around 1 s) until the task deadline or local cancellation. Aborting the turn calls `cancelTask`; a late terminal result for a cancelled or superseded turn is ignored by task id and turn revision. The reply appears when the task succeeds. This reuses durable task records and existing cancellation semantics; omp no-tools turns are short enough that token streaming is not needed to unblock chat. Task-event subscription and incremental deltas are deferred to a separate change.

### Allow an explicit task route without changing global routing

Add an optional `{ configId, model }` route selection to task submission. The gateway validates that the configuration exists, is enabled, and exposes the model (or the existing explicit-model allowance), applies the same caller/route/tool/capability checks as configured routes, and captures the resolved route on the task. Omitting it keeps the existing purpose/default route behavior. The route is captured at submission, so later routing edits affect only new tasks. Alternative — mutating the default route when a session changes its model — would make one session's choice change other sessions, so it is rejected.

The composer's model option id encodes the provider configuration id and model id, for example `configId/model`; the chat source decodes it into the explicit route. The Models default-route form uses the same validation through `setRouting`.

### Keep chat state in the shell with a daemon-backed workspace source

Add a MobX `LlmSettingsModel` above routes that owns the current host, the LLM sync stores, the command client, provider snapshots, routing, model catalog options and request state. It attaches to the shared window host when available and detaches cleanly on disconnect/disposal. It maps enabled provider catalogs to `ModelOption` entries (`ready` only when the provider is enabled and ready; otherwise unavailable with a safe reason) and feeds the shell model's catalog.

The chat source implements the existing workspace-source seam. `WorkspaceSource.sendMessage` gains an optional conversation history parameter and may return the assistant message; the shell model appends the learner message and the returned reply in order on success, restores the draft and records a safe error on failure, and ignores results from aborted or superseded sends. Sources that return nothing keep the current behavior. Transcripts remain in `ShellModel` session data for the window; no persistence is added. This keeps the existing stop, retry and per-session draft behavior instead of adding a parallel chat store.

For direct web/native use, the same model exposes a session-only endpoint and token form validated like Practice (loopback `ws://` or secure `wss://`, no embedded credentials/query, bounded token, cleared after handoff, never persisted). Desktop builds obtain the host from the shared bridge and do not show credential fields.

### Use Paseo as the provider-settings and model-selection reference

Use Paseo v0.22.4 at pinned commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` as the reference for the Models destination and model-selection behavior, following `.agents/skills/cross-platform-design-system/SKILL.md` (copy first, adapt second). Reference paths: `packages/app/src/provider-settings/` (`internal/provider-list.tsx`, `provider-detail-page.tsx`, `provider-detail-sheet.tsx`, `provider-models.tsx`, `provider-refresh.tsx`, `provider-settings-form.tsx`, `instance-form-model.ts`, `add-provider-sheet.tsx`, `discovered-models.ts`, `row-summary.ts`, `provider-notice.tsx`), `packages/app/src/provider-selection/` (`model-catalog.ts`, `provider-selection.ts`, `resolve-agent-form.ts`), `packages/app/src/stores/provider-settings-store.ts` and `packages/app/src/utils/provider-definitions.ts`. The workspace frame, composer and model picker are already ported by `redesign-chat-workspace`; reuse those ports instead of copying new workspace structure.

Keep the reference's list/detail navigation, provider status and model discovery presentation, validation flow and add/edit sheet structure, but replace Paseo data, routes, agent-specific actions and styling with Ophinion primitives, semantic tokens, NativeWind classes and the daemon's provider metadata. Do not add sign-in commands, provider installation, terminal/shell actions, Paseo brand assets or Paseo daemon/relay coupling. Any file substantially adapted from Paseo must carry the Apache-2.0 attribution and modification header required by `THIRD_PARTY_NOTICES.md`; small contracts should be reimplemented in Ophinion style without copying source. Record the upstream paths and revision with the adaptation.

### Render Models and connection states with the design system

Follow `.agents/skills/cross-platform-design-system/SKILL.md`. Screens use only shared primitives: `ShellTopBar`, `Pane`, `Stack`, `Section`, `Inline`, `Text`, `Field` (and masked `Field` for secrets), `SegmentedControl`/`Switch`/`ToggleRow`, `Button`, `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`, `ListDetail` and `PressRow`; no raw controls or palette values. Use semantic tokens (`surface0`, `surface1`, `foreground`, `foregroundMuted`, `border`, `borderFocus`, `accent`, `onAccent`, `statusSuccess`, `statusWarning`, `statusDanger`). Provider list/detail uses `ListDetail` (single pane under 600 units, both panes above); size controls through the layout/density providers (28/32-unit pointer controls, at least 44-unit touch targets), wrap long provider diagnostics and model names, move focus to the provider heading or first invalid field, and announce save/test/refresh results without relying on color alone.

Provider type metadata (type, label and declarative config fields, including select options and secret markers) is exposed read-only by `add-provider-discovery-and-cache` so the form is generated from the same definitions used for validation; the client does not duplicate built-in field lists. Provider status, diagnostics and catalog come from the existing provider sync projection, with persisted stale-while-revalidate catalogs, harness model discovery and model curation also supplied by `add-provider-discovery-and-cache`. Saving invalid values shows field-specific errors while leaving the previous saved configuration active; secret values are never rendered back, only presence.

## Risks / Trade-offs

- Polling adds a small timer and request load per active chat turn. Single-user local load is negligible; bound polling and stop on terminal status, abort, or unmount.
- Chat history is intentionally lost on reload because sessions stay session-only. This keeps the change from adding a chat persistence protocol; persistence is a separate change.
- Requiring an explicit generation grant can block the first chat until the user presses Allow in Models. The alternative silent grant would weaken the gateway's default-deny rule.
- `omp` and other harness catalogs may be empty after daemon restart until the provider is tested/refreshed; chat is unavailable for that provider until the user refreshes it in Models. This matches the gateway rule that provider probing happens on explicit user action or bounded background refresh.
- The shared connection provider is being introduced by pending changes. If those land after this change, `DesktopBootstrap` must expose the bridge host and the shared connection seam must be merged first; this change must not open a second desktop bridge session per destination.
- Explicit route selection widens the protocol surface; malformed or stale routes must fail before provider calls and tests must cover disabled/missing/mismatched provider/model errors.
- Direct web/native connection still uses a memory-only token; no offline queueing or credential persistence is added.
