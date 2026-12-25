# Tasks

## 1. Daemon task access and provider metadata

- [ ] 1.1 Add an optional explicit `{ configId, model }` route to task submission in the protocol schemas and gateway resolution. Validate configuration existence, enabled state, catalog/allowance and existing capability/grant/policy checks, fail before provider calls for invalid routes, and capture the resolved route on the task. Verify tests for explicit route, missing/disabled/mismatched provider or model, unavailable model, tool/capability mismatch, default-route fallback and later routing changes not affecting an existing task.
- [ ] 1.2 Expose `submitTask` through the existing LLM command router and composition root, forwarding to `gateway.submitTask` with the local runtime caller identity; keep `getTask`/`cancelTask` owner checks and enforce the `llm.generate` caller grant. Verify tests for granted submit/query/cancel, ungranted unauthorized submission, missing provider, malformed request, cancellation terminating provider/harness work, idempotent submission and access not implying tools.
- [ ] 1.3 Consume provider type metadata, persisted stale catalogs and harness model discovery delivered by `add-provider-discovery-and-cache`, and verify that chat shows the provider's real status/catalog states without an empty flash. Automated tests MUST use deterministic snapshots and make no external model requests.

## 2. Client LLM and chat bindings

- [ ] 2.1 Extend the client LLM bindings with `submitTask`, task polling with bounded interval/backoff until terminal status or deadline, cancellation through `cancelTask`, provider-type metadata reads and a route id encoder/decoder for `configId`/model pairs. Verify unit tests for submit/poll/cancel, aborted waits, late results ignored, timeout/budget/cancelled errors, malformed responses and route encoding with slashes in model ids.
- [ ] 2.2 Add a MobX LLM settings/chat model above routes that attaches to the shared window connection (desktop bridge or explicit session-only endpoint/token on web/native), opens the provider/routing/recovery sync stores, maps enabled provider catalogs to shell model options with safe unavailable reasons, and supports provider create/edit/enable/disable/remove, write-only secret presence, test/refresh, default routing and the explicit "Allow chat" caller-grant action. Consume the shared connection provider from `add-desktop-learning-connection`/`add-graph-editing-and-diagnostics`; do not open a second desktop bridge session. Verify unit tests for bridge attachment/detachment, direct connection validation and token clearing, catalog mapping, unavailable states, CRUD validation, provider test failures and grant absence/allowance.
- [ ] 2.3 Implement a daemon chat workspace source and extend the workspace-source seam with conversation history and an optional assistant reply return. Submissions send prior session messages plus the new message with the selected explicit route, one active turn per session, bounded deadline and conversation-scoped idempotency; Stop cancels the daemon task and ignores late results; successful turns append the learner message and reply in order; failures restore the draft and expose only safe bounded reasons. Verify shell/source unit tests for first turn, multi-turn context, per-session model routes, duplicate submit, stop, late result, retry without duplicate learner message, safe provider/grant/route/timeout errors and transcript preservation across session switches/reload.

## 3. Models destination UI and docs

- [ ] 3.0 Review the pinned Paseo v0.22.4 provider-settings and provider-selection reference paths listed in `design.md` before porting, choose which provider list/detail/form/model-catalog structures to adapt, reuse the `redesign-chat-workspace` ports for workspace parts, and record upstream paths, revision, Apache-2.0 notices and modification headers in the adapted files and `THIRD_PARTY_NOTICES.md`. Verify no Paseo brand assets, sign-in commands, provider installation actions or Paseo daemon coupling enter the adaptation.
- [ ] 3.1 Replace the Models placeholder with connected states using only shared primitives (`ShellTopBar`, `Pane`, `Stack`, `Section`, `Inline`, `Text`, `Field`, `SegmentedControl`/`Switch`/`ToggleRow`, `Button`, `StatusBadge`, `Alert`, `LoadingState`, `EmptyState`, `ListDetail`, `PressRow`) and semantic tokens. Show connection/loading/failed/empty states, provider list and detail with type, enabled state, status, bounded diagnostic and model catalog, plus test/refresh and enable/disable/remove actions. Verify connection states, provider status mapping, focus restoration and safe diagnostics; verify compact (<600 units) and wide layouts, pointer (28/32-unit) and touch (44-unit) sizing, long labels and text scaling.
- [ ] 3.2 Build provider add/edit and default-route forms from daemon provider-type metadata, including required fields, command/text/number/select fields, masked write-only secret fields with presence-only display, field-specific validation with previous valid config preserved, and the explicit generation-access action when missing. Verify create/edit of an `omp` provider, invalid saves, secret non-disclosure, routing save validation and keyboard-only completion; verify compact and wide layouts, pointer/touch sizing and focus to the first invalid field.
- [ ] 3.3 Update `docs/design.md` with connected chat/model states, provider management, connection-source behavior and verification limits; verify Prettier formatting and app/client typecheck.

## 4. Integrated verification

- [ ] 4.1 Add unit and browser acceptance against an isolated local daemon and deterministic fake provider responses covering provider catalog discovery, send/reply, multi-turn context, per-session model route, stop/cancel, retry without duplicate messages, safe failures, provider CRUD, refresh/test and default routing. Automated tests MUST make no external model requests.
- [ ] 4.2 Manually smoke the real local `omp` provider: configure/edit it in Models, refresh status/catalog, send a chat message from the desktop and web builds, stop an in-flight reply and verify the reply and transcript behavior. Record native keyboard/touch evidence as unverified where no native target exists.
- [x] 4.3 Run `openspec validate add-llm-chat --strict` and `pnpm run ci`; record results and any pre-existing failures separately.

## Workflow follow-up

- Archive the change after review and verification are complete.

  `OPENAI_API_KEY` is excluded by `DEFAULT_HARNESS_ENV_ALLOWLIST` (security invariant preserved).
Final checks on 2026-12-25: `openspec validate add-llm-chat --strict` passed; `pnpm run ci` passed
(Prettier, ESLint, typecheck, build, 152 test files / 1556 tests, OpenSpec 18 passed). No
pre-existing failures.
