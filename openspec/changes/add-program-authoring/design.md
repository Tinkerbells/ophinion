# Design

## Context

See [proposal.md](./proposal.md) for motivation and the four delta specs for required behavior.

Current constraints that shape the implementation:

- `docs/system-design.md` makes the learning journal the source of truth, the daemon the only
  writer, and the runtime protocol the only client transport. The learning core already owns
  concept upserts, prerequisite replacement, cycle rejection, graph limits, receipts, snapshots
  and replay (`packages/daemon/src/learning/{model,core,journal,receipt}.ts`).
- `packages/protocol/src/learning/descriptor.ts` already notes that "thin clients, CLI commands
  and the daemon journal/model import this module at startup", but no CLI exists yet. Concept
  identifiers, text bounds, prerequisite bounds and graph limits are defined there.
- The daemon serves an authenticated local IPC endpoint and publishes an owner-only instance record
  without the token (`packages/daemon/src/runtime/{endpoint,instance,token,server}.ts`). The token
  lives in `<dataDir>/runtime/token` with mode 0600.
- The LLM gateway already owns per-task internal MCP endpoints with hashed, revocable per-task
  bearer tokens, tool grants, permission policy and workspace provisioning
  (`packages/daemon/src/llm/{mcp-server,mcp-bridge,token-registry,workspace}.ts`). A workspace CLI
  must reuse that boundary rather than hand out the owner runtime token.

## Goals / Non-Goals

**Goals**

- One declarative format, one shared validator, one daemon apply transaction and one CLI client.
- File payloads + CLI transport + skill guidance instead of one model tool per graph entity.
- Core ownership preserved: atomic journal transaction, provenance, replay, sync updates and
  backup compatibility.
- Works for an owner at a terminal and for a daemon-managed LLM task without credential confusion.

**Non-Goals**

- No question, exercise, grading, session-mode or diagnostic entities.
- No program UI, chat-to-program orchestration or material ingestion in this change.
- No deletion of concepts absent from a program document; manual graph removal stays the explicit
  deletion path.
- No direct SQLite/journal access from the CLI and no implicit daemon lifecycle management.

## Decisions

### 1. JSON program document, self-contained, direct concept identifiers

Use a UTF-8 JSON document (not YAML) to avoid a new parser dependency and keep strict validation
identical across CLI and daemon. The document is:

```json
{
  "schemaVersion": 1,
  "program": "frontend-interview",
  "concepts": [
    {
      "id": "javascript-scope",
      "title": "Lexical scope",
      "description": "Explain how closures capture bindings.",
      "topic": "javascript",
      "prerequisites": []
    }
  ]
}
```

- `program` matches `^[a-z][a-z0-9-]{0,63}$` and is provenance metadata, not part of concept ids.
- `concepts[].id` uses the existing learning concept identifier bounds and is the same identity
  used by manual graph editing; `title`, `description`, `topic` and `prerequisites` reuse existing
  learning bounds and defaulting (`general` topic when omitted).
- Every prerequisite MUST resolve inside the same document, making the document self-contained.
  Applying a listed concept replaces its prerequisite list with the document's list; unlisted
  concepts keep their current prerequisites. This makes a generated file portable and prevents
  accidental edges to stale graph state.
- Unknown fields and evidence-shaped fields (`attempts`, `mastery`, `stage`, `dueAt`, plan fields)
  are rejected instead of ignored.
- Bounds: at most 512 concepts and 512 KiB serialized bytes per document, keeping one apply request
  and its journal event comfortably inside the runtime's 1 MiB frame limit. Oversize is rejected
  before any state read.

Alternative considered: YAML with comments. Rejected for the first cut because it adds a parser
and duplicate validation surface; JSON is already supported by every model and harness.

### 2. Shared `@ophinion/program` package for schema, validation, diff and export

Create `packages/program` with zero React/Node-only dependencies:

- descriptors and wire schemas for the document, validation diagnostics and change summary;
- pure `validateProgramDocument`, `diffProgramAgainstGraph` and `buildProgramDocument` functions;
- canonical serialization for deterministic export and digesting.

The daemon's program apply uses this validator before creating journal events and the CLI uses the
same functions for `lint`, `check` and `export`. This avoids a second graph-integrity rule set in
the CLI: cycle and prerequisite checks cannot drift between offline lint and daemon apply.

`check` is implemented as a read of the existing `learning.graph` snapshot followed by the shared
diff and validator, so it needs no new read-only protocol message and cannot mutate state. The
daemon re-validates under the single-writer commit boundary during `apply`, so a stale CLI check
never authorizes a stale write.

### 3. One `program.applied` journal event and one `learning.program` transaction

Add a `program.applied` learning journal event carrying:

- `program`: the document program identifier;
- `digest`: SHA-256 hex of the canonical compact serialization of the validated document;
- `concepts`: normalized concepts with resolved prerequisites and defaulted topic.

The journal record's `recordedAt` supplies application time; secrets and source paths are not
stored. The reducer validates the event and applies all upserts and prerequisite replacements in
one step, reusing the existing model rules. A refused apply appends no event.

A new `learning.program` sync transaction (`applyProgram` intent with the document) is registered
alongside `learning.graph` and `learning.attempts`. Its accepted receipt commits the single event
and uses the existing accepted/rejected transaction envelope without changing the sync protocol
response shape. The CLI and the task-mode MCP tool compute the change summary (`created`,
`updated`, `unchanged`, prerequisites changed) from the shared diff against the graph snapshot and
return it with the accepted outcome. Duplicate transaction delivery is answered by the existing
receipt/idempotency machinery. When the desired concepts and prerequisites already equal the live
graph, the daemon still records the accepted apply receipt and provenance event without concept or
prerequisite changes, so the outcome is durable and the graph stays unchanged.

Adding the event type extends the learning journal event contract without changing the record
envelope or snapshot shape. The parser keeps reading legacy schema-version-1 event lines and
schema-version-2 envelopes as before, rejects malformed or unknown events without guessing, and
preserves the existing pre-upgrade backup path. Older binaries refuse journals containing the new
event type rather than dropping it. Replay and snapshot-plus-tail recovery apply the same reducer
path.

Alternative considered: emitting one upsert plus one prerequisites event per concept in one
transaction. Rejected because the 1024-event receipt ceiling and duplicate-event overhead add
failure modes for large programs; one bounded `program.applied` event is simpler to validate and
replay. Alternative considered: storing program files or provenance in a new SQLite module.
Rejected because provenance is learning history and belongs in the journal so backup and replay
already preserve it.

### 4. `ophinion` CLI as a thin owner client

Create `packages/cli` with binary `ophinion`. It depends on `@ophinion/protocol`,
`@ophinion/program` and the `ws` package; it does not import daemon internals and never opens
journal, snapshot, SQLite, settings or backup files.

- Resolution: `--data-dir` or `OPHINION_DATA_DIR` or the daemon default data directory; endpoint
  from `<dataDir>/runtime/instance.json` (or `OPHINION_DAEMON_ENDPOINT` when supplied); credential
  from `<dataDir>/runtime/token` read only when present and mode checked owner-only. The CLI never
  creates or rotates a token and never starts/stops a daemon.
- Transport: connect the existing runtime WebSocket protocol over the local Unix socket/named pipe
  endpoint (or an explicit loopback URL option), complete `runtime.hello`, reuse the protocol
  schemas and client sync transaction semantics. No new daemon auth token type for owner mode.
- Commands:
  - `ophinion program lint <file>` — offline validation; no daemon.
  - `ophinion program check <file>` — snapshot + shared diff/validation; no mutation.
  - `ophinion program apply <file>` — `learning.program` transaction; prints change summary.
  - `ophinion program export [--program <id>] [--output <file>]` — graph snapshot → deterministic
    document; stdout by default, atomic temp-file replace when writing a file.
  - `ophinion graph show` — read-only graph snapshot in JSON/human form.
  - `ophinion daemon status` — instance record + authenticated handshake status.
- Output: `--json` emits exactly one JSON envelope on stdout with `ok`, `command`, `result`,
  `errors` (stable `code`, `message`, optional `path`/`conceptId`) and exit status; human output
  goes to stdout/stderr separately. Exit statuses: `0` success, `1` invalid usage/document,
  `2` daemon refusal/conflict, `3` unavailable/unauthorized, `4` unexpected protocol/internal
  failure. Messages are bounded and include no token, stack trace or raw path leaks beyond the
  resolved endpoint/data directory for the unavailable diagnostic.

### 5. Task-mode CLI uses the existing per-task MCP endpoint

A managed harness task must not receive the owner token. When a task is granted workspace access
and the `program.authoring` tool group, the gateway:

- registers `program.check`, `program.apply` and `program.export` (and a read-only graph tool) in
  the core tool catalog under the token-gated `program.authoring` group, disabled by default;
- provisions an `ophinion` shim on the workspace task `PATH` and the authoring skill file under
  `.ophinion/skills/program-authoring/SKILL.md`;
- passes task-scoped `OPHINION_TASK_MCP_URL` and `OPHINION_TASK_TOKEN` only in the child process
  environment; secrets are never written into workspace files, argv or logs and are revoked when
  the task ends or is cancelled.

When the CLI sees task-mode environment markers it uses the per-task MCP endpoint for
`program check/apply/export` and read-only graph access, and refuses owner-only commands
(`daemon status`, owner transport). Task calls therefore inherit the existing tool catalog
filtering, `preapproved`/`ask`/`deny` policy, awaiting-permission flow, timeouts, budgets, audit and
revocation from `llm-gateway`. If the task env is partial or the token is revoked, the CLI fails
unauthorized instead of falling back to the owner token file.

The shipped skill lives with the CLI package (`packages/cli/skill/SKILL.md`) and is copied
verbatim into managed workspaces and available for external agents to install. It documents the
document schema, the lint → check → apply loop, exit statuses and the ban on direct data-file
access.

### 6. Tooling and tests

- Shared program package unit tests cover schema errors, unknown fields, cycles, self-references,
  duplicate ids, bounds, deterministic export and round-trip diff.
- Learning-core tests cover atomic accepted/refused apply, evidence preservation, unlisted
  concepts, replay/snapshot recovery, v1 journal compatibility, new schema refusal, provenance and
  duplicate retry.
- Daemon runtime tests cover the new transaction route, live graph/plan updates, structured
  refusals and duplicate delivery.
- CLI integration tests start a real daemon over a temporary local endpoint and cover lint without
  daemon, check, apply, unchanged reapply, export, unavailable/auth failures, JSON output, exit
  statuses, stopped-daemon no-write proof and absence of secret output.
- Gateway tests cover task-scoped CLI env/credential isolation, granted apply, ask/deny paths,
  revocation and workspace provisioning without the owner token.

## Risks / Trade-offs

- **Generated documents can be large or invalid** → strict bounds, offline lint, check diff and
  atomic all-or-nothing apply; agents get machine-readable error paths for repair loops.
- **A reapply can overwrite manual graph edits to listed concepts** → document semantics are
  desired-state only for listed concepts and never delete unlisted concepts; check shows the diff
  before apply, and manual edits remain possible after apply. Provenance records which program
  last changed the concept.
- **Journal schema extension can break older binaries or backups** → bump event schema version
  with backward reading of v1 records, pre-upgrade backup, explicit refusal of newer data and
  compatibility/recovery tests.
- **Workspace CLI could bypass gateway permissions if given owner credentials** → task mode uses
  the per-task MCP endpoint/token only; owner token is never provisioned; revocation and policy are
  tested.
- **Concurrent writers** → the CLI is only a client; daemon revalidates at commit and remains the
  single writer. No CLI-side transaction or merge logic exists.
- **Large apply frames** → 512 KiB/512-concept bounds keep apply inside the existing 1 MiB frame
  and payload limits; oversize fails before decode/commit.

## Migration Plan

1. Add `@ophinion/program` and protocol descriptors/schemas, then extend the learning model,
   journal parser/reducer and core with the new event and transaction while continuing to read
   existing journals.
2. Register the transaction in daemon composition; add client learning helper method.
3. Add the CLI package and commands; then wire task-scoped tool group, workspace provisioning and
   skill asset in the LLM gateway.
4. Update docs and run repository checks (`pnpm run ci`, `openspec validate --all`) plus CLI
   integration smoke against a temporary daemon.
5. Rollback: stop using the new CLI/transaction and the new event type is ignored only by a fixed
   daemon; rolling back to an older daemon after program applies requires restoring the pre-upgrade
   backup because older binaries refuse the newer schema, consistent with the existing migration
   rule.
