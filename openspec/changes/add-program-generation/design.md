# Design

## Context

See [proposal.md](./proposal.md) for motivation and the two delta specs for required behavior.

The current tree already has the pieces generation should build on:

- `@ophinion/program` owns the declarative document contract, validation, diff, deterministic
  serialization and `PROGRAM_AUTHORING_SKILL`. `@ophinion/protocol` already depends on it.
- The LLM gateway already provides durable task records, purpose routing and fallbacks, budgets
  and deadlines, structured output schemas with bounded repair, redaction and cancellation
  (`packages/daemon/src/llm/{gateway,structured-output,task-store,task-queue}.ts`).
- The learning core exposes `commitProgramIntent({ kind: 'applyProgram', document })` and graph
  views, and the program apply transaction is atomic, provenance-recording and live-synced
  (`packages/daemon/src/learning/core.ts`).
- Chat sessions persist in the shared `daemon.db` (`chat-sessions` schema module), the composer
  and workspace shell live in `packages/ui/src/components/ui/shell`, and `apps/app` implements
  `WorkspaceSource` over the daemon's LLM settings client.
- The local command surface is the `llm.settings.request` action channel handled by
  `packages/daemon/src/llm/settings.ts` and mirrored by `packages/client/src/llm/index.ts`.
  There is no separate command rpc envelope; adding actions keeps the existing authenticated
  client/sync path without changing runtime framing.

The plugin contract currently covers manifests, extension points, server activation and tool
registration, not slash-command contributions or a learning program-generation service. This
change therefore builds the generation engine as a daemon core service and exposes the first
command in the shared composer; packaging it as a first-party plugin contribution is deferred until
that contract exists.

## Goals / Non-Goals

**Goals**

- Durable, reviewable generation that reuses existing gateway tasks and learning apply instead of
  inventing a second model or journal writer.
- One `/program` entry point in chat with predictable subcommands and durable results.
- Safe failure modes: no automatic graph writes, bounded prompts/schemas, redaction, explicit
  interruption/cancel behavior and restart recovery.
- Minimal protocol churn: existing settings actions plus a new `@ophinion/protocol/program` module
  and one additive SQLite schema module.

**Non-Goals**

- No question, exercise, diagnostic or material-extraction generation.
- No rich proposal card, diff viewer or apply button; command output stays markdown in the
  transcript and actions stay `/program` subcommands.
- No persistence of command turn text in the chat transcript schema; durable proposal state lives
  in its own record and is queried through the command.
- No plugin packaging, CLI generate command or task-mode generation credential in this change.

## Decisions

### 1. Durable generation records in one additive `program-generations` SQLite module

Add `program_generations` to `daemon.db` rather than the learning journal: generation is LLM work
with a lifecycle, not learner evidence. The record stores:

- `id`, `caller_id`, `idempotency_key`, `payload_hash`
- source metadata (`source_kind`, optional `chat_session_id`, optional `title`, optional redacted
  `instruction`) and optional routing/budget metadata; raw source material is not duplicated here
  (the gateway task record owns prompt material after redaction)
- `status` (`queued|running|ready|failed|cancelled|applied|rejected`), `task_id`, `attempts`
  (`0..2`), bounded `error_code`/`error_message`, optional validated `document_json` and `digest`
- timestamps `created_at`, `updated_at`, `finished_at`, `applied_at`, `rejected_at`, optional
  `applied_sync_id`

`document_json` is written only after `validateProgramDocument` succeeds. `payload_hash` covers the
normalized source kind/session/title/text, instruction, route, budget and deadline so idempotency
retries are exact. `program_generations` is forward-only and additive; existing databases open
without a backup migration and existing backups remain valid.

Alternative considered: store proposals only in the LLM task record. Rejected because task results
contain raw model output text and task retention/eviction is independent of a learner's reviewable
proposal; a dedicated record gives stable apply/reject state and safe bounded output.

### 2. `ProgramGenerationService` orchestrates gateway tasks lazily

Add a daemon service (with an injectable clock/id/factory and safe error reporter) using `gateway`,
`chat` session summaries/transcripts, learning graph views/apply and database access.

- **Submit**: validate request with the shared schema, compute payload hash, resolve idempotency
  replay/conflict, insert a `queued` record, build bounded prompt messages, submit one gateway task
  with `purpose: 'program-generation'`, `responseSchema: programDocumentJsonSchema()`, no required
  tools, the request budget/deadline and `idempotencyKey: 'program-generation:<id>:0'`. Store the
  task id; on synchronous submission failure mark the record `failed` with the bounded gateway
  error and return the error.
- **Prompt**: system message owns the program rules and schema; user messages carry bounded current
  graph context, the bounded source context (goal, material or chat goal+recent transcript) and
  optional instructions. Every text is redacted with the gateway/task-content redactor and bounded
  before submitting. Current graph context is a compact JSON/line summary capped well below the
  per-message limit; omitted concepts count is stated.
- **Reconciliation**: reads, apply, reject, cancel, list and startup call a serialized lazy
  reconciler. For a record with a task id, read `gateway.getTask(callerId, taskId)`:
  - active task → project `running` (or `queued`)
  - cancelled → `cancelled`
  - failed → `failed` with the task's safe error envelope
  - succeeded → take `result.structured` (or parse `result.text` as JSON only as a fallback),
    validate with `validateProgramDocument`; on success store the document/digest, mark `ready`;
    on semantic failure with attempts remaining submit one repair task carrying the previous output
    and diagnostics, update `task_id`/`attempts` and stay queued; otherwise mark `failed` with a
    bounded `program_invalid_output` error.
    For a record without a task id, check the task store for the deterministic initial idempotency
    key; attach it if present, else fail explicitly as interrupted.
- **Views**: compute `diffProgramAgainstGraph(document, learning.conceptViews())` on read for ready
  and applied records; do not persist a diff that can go stale. `list` returns newest-first bounded
  records. Source text/instruction in views are bounded; no task prompts or raw provider bodies are
  returned.
- **Apply**: reconcile, require `ready` (or return the existing applied record when already
  `applied`), call `learning.commitProgramIntent({ kind: 'applyProgram', document })`. Accepted
  updates `status=applied`, `appliedSyncId`, `appliedAt`; rejected keeps `ready` and returns a
  bounded refusal error. No separate graph write exists.
- **Reject/Cancel**: `reject` transitions `ready → rejected`; `cancel` cancels an active gateway
  task and transitions to `cancelled`; other transitions fail `conflict`.

No polling timers or daemon-wide event fan-out are added: the slash command polls the settings
action while it waits, and every read reconciles. This keeps shutdown simple and still recovers
correctly after restart. Gateway task event subscriptions remain available for future live UI.

### 3. Program protocol and settings actions

Add `@ophinion/protocol/program` (descriptor + zod schemas) with:

- `PROGRAM_GENERATION_STATUSES`, `ProgramGenerationSource` (`goal` text, `material` text+title,
  `chat` sessionId), `ProgramGenerationRequest` (`source`, optional `instruction`, optional `route`,
  `idempotencyKey`, optional `budget`, optional `deadlineAt`),
  `ProgramGenerationRecord` (id, source summary, status, attempts, document?, diff?, diagnostics?,
  error?, timestamps, optional appliedSyncId).
- Request/record/task schemas with strict keys and bounds; re-use existing LLM bounds for route,
  budget and idempotency length, and program bounds for text length/concepts. `ProgramDocument`
  and `ProgramDiff` types come from `@ophinion/program`; wire schemas validate their structural
  fields and bounds.

Extend the existing `llm.settings.request` actions with admin/local-owner actions:
`submitProgramGeneration`, `getProgramGeneration`, `listProgramGenerations`,
`cancelProgramGeneration`, `applyProgramGeneration`, `rejectProgramGeneration`. Single-record
actions return a `ProgramGenerationRecord` directly; list returns `{ generations }`. Add the
client methods and response validation to
`LlmSettingsClient`; add `submitProgramGeneration` input validation to the client. The daemon
service receives the caller id from the authenticated connection (same local caller used for
gateway tasks) so owner/Revocation semantics match other LLM commands.

Alternative considered: a new top-level request envelope. Rejected because runtime routing only
knows resources, transactions and settings requests; adding a fourth framing path for six local
actions adds protocol surface without benefit. A dedicated sync slice can be added later if the
UI needs push updates.

### 4. `/program` executes through the existing chat send path

Define shared slash-command primitives in `packages/ui/src/components/ui/shell`:

- `SlashCommandDefinition { name, description, usage }`, `CORE_SLASH_COMMANDS` with `/program`
- pure `slashCommandQuery(draft)` returning the leading command token/query when the draft starts
  with `/` and no whitespace has been typed, `filterSlashCommands`, `insertSlashCommand` and
  `parseSlashCommand(draft, commands)` returning `{ command, args }` for a complete token.

Composer palette mirrors the Paseo composer command menu: a floating bordered surface above the
composer (same width, anchored just above the composer height), single-line rows with a command
icon, name, muted arguments and truncated description, and scroll for many commands. It uses
existing shell primitives (`PressHighlight`, `Text`, theme spacing/radius/color tokens, semantic
typography); options use listbox/option accessibility roles and labels, keep focus in the field
and support tap, ArrowUp/ArrowDown/Tab/Enter and Escape. No platform-specific visual fork and no
hardcoded colors.

In `apps/app`:

- `DaemonChatWorkspaceSource.sendMessage` checks `parseSlashCommand` before chat task submission.
  Recognized `/program` with an active saved session calls the generation client methods through
  the existing `ChatHistoryConnection.settings`; it does not call `submitTask` with chat metadata
  and does not persist a chat turn. It reuses the active-turn guard so only one send/command runs
  per session, streams bounded status updates through the existing `WorkspaceTurnObserver`, and
  maps abort to `cancelProgramGeneration`.
- `/program [instruction]` in a saved chat submits `source: { kind: 'chat', sessionId: id }`,
  optional instruction, selected route and a fresh idempotency key. At home or in a local/new
  session, `/program <goal>` creates a local session and submits `source: { kind: 'goal', text }`
  instead; an empty home command returns a local goal-required reason without creating a session.
  Both poll `getProgramGeneration` with bounded backoff until terminal or abort and return markdown
  with id, status, concept/diff summary and next command. Reserved subcommands
  `show|status|list|apply|reject|cancel` execute directly in any session; `show/status/list`
  select the latest generation, `apply/reject/cancel` resolve the given id or the latest actionable
  record and return result text. Unknown subcommand or missing id returns local usage text without
  mutating.
- The existing shell pending/streaming/reply path displays the command and result in the current
  transcript; command turns are not saved to chat history. On reload `/program show` reads the
  durable record. Applying publishes normal learning graph/plan sync updates.
- `/program` with no goal on the home composer reports a local goal-required reason without
  creating a session; `/program <goal>` on home creates a local session and sends the goal-sourced
  command through the normal local-session path. Program command replies carry `persisted: false`
  so the shell never promotes a goal-only local session into a saved chat session or reloads it
  from chat history; Stop keeps the same local-session treatment. Unknown slash commands fall
  through to ordinary chat input.

### 5. Structured output schema

Add `programDocumentJsonSchema()` to `@ophinion/program` with the gateway's allowed JSON Schema
keywords only (`type`, `properties`, `required`, `additionalProperties`, `items`, `minLength`,
`maxLength`, `pattern`, `maxItems`, `minItems`): document schema v1, program id pattern, 1..512
concepts, required concept id/title/prerequisites, optional description/topic bounded, prerequisite
strings bounded, `additionalProperties: false` at every object. The shared validator remains the
authority for semantic checks (duplicates, unresolved prerequisites, self/cycles, evidence fields,
byte bound); the schema avoids unsupported `anyOf`/`uniqueItems` keywords.

### 6. Tests and verification

- Protocol/program tests: request/record schema bounds, source discrimination, idempotency fields,
  status transitions and JSON schema validity through the gateway schema validator.
- Service tests with fake gateway/chat/learning/database: submit goal/material/chat, prompt
  redaction/bounds, idempotent replay/conflict, task success → ready + diff, semantic invalid →
  one repair then failed, cancel, apply accepted/rejected/duplicate, reject/invalid transitions,
  restart reconciliation and interrupted submission failure, list ordering/limits.
- Settings/client tests: new actions in admin allowlist, argument validation, owner/caller
  isolation, client methods and response parsing, secret-free error projection.
- Slash command UI tests: pure parser/filter/insert tests and composer interaction coverage for
  open/filter/select/Escape/unknown text; app source tests for active-chat `/program` submission,
  polling progress, apply/show/list/reject/cancel subcommands, unknown command pass-through,
  missing session/model/grant failures and Stop cancellation without chat task persistence.
- Integration: daemon runtime test creates a temporary daemon, stub provider/gateway task or
  configured fixture provider, runs `/program` command path, applies proposal and observes graph
  and plan updates; restart proof for ready record and cancel proof.

## Risks / Trade-offs

- **Semantic validation is outside JSON Schema** → one bounded repair task carries diagnostics;
  remaining failures are explicit failed records, never unvalidated proposals.
- **Chat command output is not chat history** → durable generation records and `/program show`
  provide reload/other-client retrieval; persisting system transcript rows is a separate schema
  extension.
- **Lazy reconciliation** → a proposal may stay `running` in the database until a read or restart;
  command polling and read-side reconciliation make it observable without adding timers, and
  gateway recovery handles active tasks.
- **Large graph/material prompts** → bounded source text and bounded graph context keep each
  message under LLM limits; omission is stated in the prompt rather than silently truncated.
- **Local settings action growth** → six admin-only actions extend an existing validated channel;
  if future UI needs live proposals, an additive sync resource can replace polling without
  changing records.
- **Command interception scope** → only registered command names are intercepted; unknown slash
  text remains ordinary chat input, and malformed `/program` arguments fail locally without
  mutating state.
