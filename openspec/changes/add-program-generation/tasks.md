# Tasks

## 1. Program protocol and structured schema

- [x] 1.1 Add `programDocumentJsonSchema()` to `@ophinion/program` using only gateway-supported JSON Schema keywords, with bounds for document/concepts/fields and no evidence fields; verify it passes the gateway schema validator and accepts/rejects representative documents through shared validation.
- [x] 1.2 Create `@ophinion/protocol/program` with generation statuses, source/request/record types, strict zod schemas and payload/redaction-safe views; verify schema tests cover all three sources, optional fields, bounds, unknown fields, statuses and document/diff shapes.
- [x] 1.3 Extend the local LLM settings command contract with admin-only `submitProgramGeneration`, `getProgramGeneration`, `listProgramGenerations`, `cancelProgramGeneration`, `applyProgramGeneration` and `rejectProgramGeneration` actions plus client methods/validation; verify daemon and client tests cover argument validation, result parsing, owner/caller isolation and secret-free errors.

## 2. Durable generation service

- [x] 2.1 Add the additive `program-generations` SQLite schema module and open it in daemon runtime composition; verify fresh initialization, existing `daemon.db` migration and malformed row handling tests.
- [x] 2.2 Implement `ProgramGenerationService` submission with bounded goal/material/chat source loading, redaction, prompt construction, current-graph context, deterministic gateway task submission (`program-generation`, structured schema, no required tools) and idempotent replay/conflict; verify service tests cover each source, bounds/redaction, replay, conflict, missing chat and provider/grant failures.
- [x] 2.3 Implement lazy reconciliation, success validation/diff projection, one bounded semantic repair task and failure/cancellation projection, including startup linking by deterministic task idempotency key and explicit interrupted-submission failure; verify tests for ready, repaired, exhausted invalid output, task failure/cancel, restart and interrupted cases.
- [x] 2.4 Implement explicit apply/reject/cancel transitions over existing learning `commitProgramIntent`, preserving readiness on graph refusal and idempotent duplicate apply; verify tests for accepted apply with projection updates, refusal, duplicate apply, reject/cancel and invalid transitions.
- [x] 2.5 Wire the service into daemon composition and settings handling with the authenticated caller id; verify runtime/settings integration covers submit/get/list/apply/reject/cancel and ownership boundaries.

## 3. Shared slash command composer

- [x] 3.1 Add shared pure slash-command primitives to the UI shell (`SlashCommandDefinition`, `CORE_SLASH_COMMANDS` with `/program`, query/filter/insert/parse helpers) and unit tests for leading-token detection, prefix filtering, argument parsing, insertion and ordinary slash text.
- [x] 3.2 Add the composer command palette using existing UI primitives and theme tokens with accessible listbox/option semantics, touch/tap selection and ArrowUp/ArrowDown/Tab/Enter/Escape handling; verify compact and wide layouts and pointer/touch sizing with component/StoryLite checks.
- [x] 3.3 Verify ordinary chat submission remains unchanged when no command is active or when the draft contains unknown slash text; cover input focus retention, palette dismissal and keyboard submit behavior.

## 4. Chat `/program` execution

- [x] 4.1 Add a client polling helper for generation requests with bounded backoff, abort/cancel handling and terminal status detection; verify tests for ready/failed/cancelled, timeout/abort, backoff bounds and safe errors.
- [x] 4.2 Intercept recognized `/program` in the daemon chat workspace source: require an active saved session, submit chat-sourced generation with optional instruction and selected route, stream progress, Stop/cancel handling and no chat task/turn persistence; verify app source tests for all of these paths.
- [x] 4.3 Implement `/program` subcommands `show|status|list|apply|reject|cancel`, deterministic safe markdown result formatting, latest/actionable id resolution and local usage/not-found errors; verify tests for each subcommand, invalid ids/arguments, unknown command pass-through and secret-free failures.
- [x] 4.4 Verify applying a proposal publishes normal graph/plan updates in the active workspace and generation records remain retrievable after reload/other client; add app/integration tests for these flows.
- [x] 4.5 Allow `/program <goal>` from the home composer to open a local session and submit a goal-sourced generation, keep empty `/program` as a local goal-required error, and match the Paseo composer command menu (floating menu above the composer with icon, name, muted arguments and truncated description); verify app, model, UI and browser checks.

## 5. Documentation and end-to-end verification

- [x] 5.1 Document `/program` generation commands, sources, review/apply semantics and limits in `docs/program-authoring.md`; verify documented command examples match implemented behavior/tests.
- [x] 5.2 Run an end-to-end scenario against a temporary daemon with a fixture provider/task: `/program` generates a proposal, `/program apply` updates graph/plan, duplicate apply is idempotent, `/program show` works after restart and `/program cancel` stops an active task; verify no chat turn is written for command execution.
- [x] 5.3 Run targeted UI/app/daemon tests and `pnpm run ci` plus `openspec validate --all`; verify compact/wide and pointer/touch surface checks and that all checks pass.
