# Program authoring

A program document is a UTF-8 JSON file that declares a self-contained concept graph: concept
identifiers, titles, optional descriptions and topics, and prerequisite references inside the same
document. Programs describe graph definitions only; learning evidence and plan state are not
authorable.

## Document schema

The root object has exactly these fields:

| Field           | Type   | Required | Rules                                                                                   |
| --------------- | ------ | -------- | --------------------------------------------------------------------------------------- |
| `schemaVersion` | number | yes      | Must be `1`. Other versions are rejected.                                               |
| `program`       | string | yes      | Provenance identifier matching `^[a-z][a-z0-9-]{0,63}$`. It is not part of concept ids. |
| `concepts`      | array  | yes      | At most `512` concept objects. An empty array is valid.                                 |

Each concept object has exactly these fields:

| Field           | Type   | Required | Rules                                                                                                                                          |
| --------------- | ------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | string | yes      | Nonblank, at most `128` characters, no control characters. Unique within the document. This is the same identity used by manual graph editing. |
| `title`         | string | yes      | Nonblank, at most `256` characters.                                                                                                            |
| `description`   | string | no       | At most `4096` characters.                                                                                                                     |
| `topic`         | string | no       | Nonblank, at most `64` characters. Omitted topic defaults to `general`.                                                                        |
| `prerequisites` | array  | no       | Up to `128` identifiers of concepts in this document. Omitted defaults to `[]`. Entries must be unique.                                        |

## Document bounds

- At most `512` concepts per document.
- At most `512 KiB` (`524288` UTF-8 bytes) per serialized document. Oversize documents are rejected
  before any state is read or changed.
- Unknown fields at the root or on any concept are rejected instead of ignored.

## Prerequisites

- Every prerequisite reference MUST resolve to a concept `id` in the same document. External or
  stale graph references are invalid.
- A concept cannot list itself as a prerequisite.
- Prerequisite references cannot form a cycle, including a direct two-concept cycle or a longer
  chain.
- Fresh documents declare prerequisites for each concept that needs them. Applying a listed concept
  replaces its prerequisite list with the document's list; unlisted graph concepts keep their
  prerequisites.

## Evidence exclusions

Program documents never author attempts, mastery, review schedules or plan state. Fields such as
`attempts`, `attempt`, `attemptCount`, `attemptId`, `lastAttemptAt`, `lastOutcome`, `mastery`,
`masterySource`, `stage`, `intervalDays`, `dueAt`, `needsReexplanation`, `diagnosticMastered`,
`lastDiagnosticOutcome`, `evidence`, `schedule`, `schedules`, `reviewSchedule`, `nextReviewAt`,
`reviewedAt`, `plan`, `plans`, `planItem` and `planItems` are rejected with the
`program.evidence_not_allowed` diagnostic anywhere in the document.

## Validation diagnostics

Validation returns stable diagnostic codes with document locations. Locations use dot and bracket
paths such as `concepts[2].title` or `concepts[2].prerequisites[0]`; document-level failures use
`$`. Example codes: `program.missing_field`, `program.blank_field`, `program.invalid_type`,
`program.field_too_long`, `program.unknown_field`, `program.evidence_not_allowed`,
`program.unsupported_schema_version`, `program.duplicate_concept_id`,
`program.duplicate_prerequisite`, `program.too_many_prerequisites`, `program.too_many_concepts`,
`program.oversize`, `program.unresolved_prerequisite`, `program.self_prerequisite` and
`program.prerequisite_cycle`.

## Example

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
    },
    {
      "id": "javascript-closures",
      "title": "Closures",
      "description": "Explain how a function retains access to its lexical environment.",
      "topic": "javascript",
      "prerequisites": ["javascript-scope"]
    }
  ]
}
```

## Local CLI

`@ophinion/cli` ships the `ophinion` binary as an ordinary authenticated client of the local
daemon. It never reads or writes the learning journal, snapshots, daemon database, settings or
backups, and it never starts or stops a daemon. Program files are read from the explicit path you
pass; export writes only the explicit `--output` path. Commands that need the daemon resolve the
data directory from `--data-dir`, `OPHINION_DATA_DIR` or `~/.ophinion`, read the runtime instance
record and owner-only token under `<dataDir>/runtime/` (or use `OPHINION_DAEMON_ENDPOINT`), perform
the standard runtime handshake, and dispose the connection before exiting.

### Installation and invocation

When `@ophinion/cli` is installed or linked, invoke the binary as `ophinion`. From this workspace
after building:

```sh
pnpm --filter @ophinion/cli run build
node packages/cli/dist/main.js --help
```

The same invocation works for every command below; examples use `ophinion` for the installed
binary and `node packages/cli/dist/main.js` in the temporary-daemon smoke sequence.

### Global options

| Option              | Behavior                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--data-dir <path>` | Use this data directory. `--data-dir=<path>` is also accepted. Overrides `OPHINION_DATA_DIR` and the default `~/.ophinion`. |
| `--json`            | Emit exactly one JSON envelope on stdout and nothing on stderr. No progress output.                                         |
| `--help`, `-h`      | Print command usage and exit `0`. With `--json`, returns a `help` envelope containing the usage text.                       |

`OPHINION_DAEMON_ENDPOINT` may override the runtime endpoint for an explicit loopback or test
socket; when set, `daemon status` reports `instance: null`. The CLI never creates or rotates the
runtime token.

### Commands

#### `ophinion program lint <file>`

Validates a program document completely offline: JSON syntax, schema version, fields, bounds,
concept identifiers, prerequisite resolution and cycles. It does not contact the daemon, resolve a
data directory or require a runtime token.

- Exit `0`: `result` is `{ "valid": true, "program": "<id>", "conceptCount": <number> }`.
- Exit `1`: `result` is `null` and `errors` contains every validation diagnostic with `code`,
  `message`, `path` and optional `conceptId`. Unreadable input uses `program.read_failed`.

#### `ophinion program check <file>`

Validates the document offline first, then connects to the daemon, reads the current graph
snapshot, and diffs the document against it. It never mutates state. A validation failure exits
`1` before connecting; an unreachable or unauthorized daemon exits `3` and never returns an empty
diff.

- Success `result`:
  ```json
  {
    "program": "frontend-interview",
    "summary": { "created": 1, "updated": 1, "unchanged": 1, "prerequisitesChanged": 1 },
    "diff": {
      "concepts": [
        {
          "id": "concept-id",
          "status": "created | updated | unchanged",
          "fields": { "title": { "from": "old", "to": "new" } },
          "prerequisites": { "added": ["a"], "removed": ["b"] }
        }
      ],
      "created": ["concept-id"],
      "updated": [],
      "unchanged": [],
      "prerequisitesChanged": [],
      "summary": { "created": 1, "updated": 0, "unchanged": 0, "prerequisitesChanged": 0 }
    }
  }
  ```
- Human mode prints the summary line followed by one line per concept, marked `created`, `updated`
  (with changed fields and prerequisite additions/removals) or `unchanged`.

#### `ophinion program apply <file>`

Validates the document offline before connecting, then reads the live graph, computes the diff and
submits one `learning.program` transaction. The daemon revalidates against the current graph and
records the accepted transaction; a refusal leaves the graph unchanged.

- Success `result`:
  ```json
  {
    "program": "frontend-interview",
    "summary": { "created": 2, "updated": 0, "unchanged": 0, "prerequisitesChanged": 1 },
    "unchanged": false,
    "diff": { "...": "same shape as program check" },
    "transaction": { "status": "accepted", "transactionId": 1, "syncId": 2 }
  }
  ```
  `unchanged` is `true` when `summary.created` and `summary.updated` are both `0`. In that case the
  CLI still submits the transaction so the daemon records a durable accepted receipt and
  provenance, and human output says the program is unchanged.
- Human mode prints one concise applied/unchanged line with the summary and transaction/sync ids.
- Exit `2`: the daemon rejected the transaction; `errors` contains the daemon refusal code (for
  example `learning.prerequisite_cycle` or a `daemon.*` code).
- Exit `3`: the daemon is unavailable or the credential was refused. If the transaction outcome is
  unknown, the error code is `daemon.outcome_unknown`.

#### `ophinion program export [--program <id>] [--output <file>]`

Reads the graph snapshot and builds a deterministic program document: concepts sorted by `id`,
prerequisite lists sorted, topics defaulted to `general`, and no attempts, mastery, schedules or plan
state. `--program` must match `^[a-z][a-z0-9-]{0,63}$`; it defaults to `exported-graph`.

- Without `--json` and without `--output`, stdout is exactly the canonical serialized document
  (two-space indentation, sorted fields and concepts, trailing newline).
- With `--output <file>`, the CLI writes the canonical document atomically: it creates a temp file
  in the target directory, writes and fsyncs it, then renames it over the target. An existing target
  is preserved on any failure and temp files are removed. Human mode prints
  `Wrote program <id> (<n> concepts)`.
- With `--json`, stdout is the single envelope; `result` is
  `{ "program": "<id>", "conceptCount": <n>, "written": <boolean>, "document": <program document> }`.
- Round-trip: running `program check` with the exported file against the same graph reports every
  concept as `unchanged` and zero prerequisite changes.
- Exit `1` for an invalid program id or usage; exit `3` when export cannot read the live graph;
  exit `4` when the output file cannot be written (`cli.output_failed`).

#### `ophinion graph show`

Reads the live graph snapshot sorted by concept id.

- JSON `result`: `{ "count": <n>, "concepts": [ <learning concept view>, ... ] }`. This includes the
  daemon's graph projection fields such as prerequisites, mastery and attempt counts; use
  `program export` when a program document without learning evidence is needed.
- Human mode prints `Graph: <n> concepts` and one line per concept:
  `<id> | <title> | <topic> | prerequisites: <ids or none>`.

#### `ophinion daemon status`

Connects and completes the authenticated `runtime.hello` handshake, reports status, then disposes
the connection.

- JSON `result`:
  ```json
  {
    "dataDir": "/resolved/data/dir",
    "endpoint": { "kind": "unix", "path": "/resolved/data/dir/runtime/daemon.sock" },
    "connected": true,
    "handshake": { "status": "connected", "daemonId": "..." },
    "instance": {
      "pid": 12345,
      "startedAt": "2026-12-26T00:00:00.000Z",
      "endpoint": { "kind": "unix", "path": "..." },
      "protocolVersion": 6,
      "serverVersion": "0.0.0",
      "desktopManaged": false
    }
  }
  ```
  `instance` is `null` when the endpoint came from `OPHINION_DAEMON_ENDPOINT`.
- Human mode prints a `Daemon connected (...)` line with data directory, endpoint, server version,
  protocol version and pid when the instance record is present.

### JSON envelope

With `--json`, stdout contains exactly one JSON document followed by a newline:

```json
{
  "ok": true,
  "command": "program apply",
  "result": { "...": "command-specific result or null on error" },
  "errors": []
}
```

- `ok` is `true` only for exit status `0`.
- `command` is the canonical command name (`program lint`, `program check`, `program apply`,
  `program export`, `graph show`, `daemon status`, `help`) or `ophinion` for unrecognized or
  invalid global usage.
- `result` is `null` whenever `ok` is `false`.
- `errors` is always an array. Each entry has `{ "code": "<stable code>", "message": "<bounded
message>" }` plus optional document `path` and `conceptId`. Validation errors use the diagnostic
  codes from the shared validator; other stable codes include `cli.invalid_usage`,
  `program.read_failed`, `program.invalid_program_id`, `daemon.unavailable`, `daemon.unauthorized`,
  `daemon.outcome_unknown`, `cli.output_failed` and `cli.internal_error`. Daemon refusals use the
  server's `domainCode` when present, otherwise `daemon.<sync error code>`.
- Messages are bounded to 512 characters. Output never contains the runtime token, credentials,
  stack traces or raw state paths; unavailable diagnostics name only the resolved data directory
  and endpoint.

In human mode, success prints concise output to stdout and failures print one
`code: message [path] (concept id)` line per error to stderr. Export without `--output` is the
exception where stdout is the document itself.

### Exit statuses

| Status | Meaning                                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`    | Success (including `--help` and `program lint` with a valid document).                                                                                                          |
| `1`    | Invalid usage or invalid document: bad options or arguments, unreadable program file, parse/schema/validation diagnostics, invalid `--program` id.                              |
| `2`    | Daemon refusal or conflict: a rejected transaction or graph refusal response.                                                                                                   |
| `3`    | Daemon unavailable or unauthorized: no reachable compatible daemon, missing/insecure token, refused credential, or unknown transaction outcome. State files are left unchanged. |
| `4`    | Unexpected protocol, output or internal failure (for example an output write failure or malformed protocol response).                                                           |

### Lint → check → apply workflow

```sh
# 1. Write program.json (see the Example above), then validate offline.
ophinion program lint program.json

# 2. Inspect the planned changes against the live graph without mutating it.
ophinion program check program.json --json

# 3. Apply atomically; the daemon records provenance and graph/plan updates.
ophinion program apply program.json --json

# 4. Reapplying the same file reports unchanged and records a durable receipt.
ophinion program apply program.json --json

# 5. Export the current graph and verify a no-change round-trip.
ophinion program export --program frontend-interview --output exported.json
ophinion program check exported.json --json
```

Stop and fix the document when `lint` or `check` reports diagnostics, and report daemon refusals
from `apply` instead of retrying around them or editing daemon state files directly.

### Temporary-daemon smoke sequence

Run from the repository root after `pnpm --filter @ophinion/cli run build` and with the daemon
package built:

```sh
TMP="$(mktemp -d)"
DATA_DIR="$TMP/data"
cat > "$TMP/program.json" <<'JSON'
{
  "schemaVersion": 1,
  "program": "frontend-interview",
  "concepts": [
    { "id": "javascript-scope", "title": "Lexical scope", "topic": "javascript" },
    {
      "id": "javascript-closures",
      "title": "Closures",
      "topic": "javascript",
      "prerequisites": ["javascript-scope"]
    }
  ]
}
JSON

node packages/cli/dist/main.js program lint "$TMP/program.json" --json

OPHINION_DATA_DIR="$DATA_DIR" node packages/daemon/dist/runtime/main.js &
DAEMON_PID=$!
for _ in $(seq 1 50); do
  [ -f "$DATA_DIR/runtime/instance.json" ] && break
  sleep 0.1
done

node packages/cli/dist/main.js program check "$TMP/program.json" --data-dir "$DATA_DIR" --json
node packages/cli/dist/main.js program apply "$TMP/program.json" --data-dir "$DATA_DIR" --json
node packages/cli/dist/main.js program apply "$TMP/program.json" --data-dir "$DATA_DIR" --json
node packages/cli/dist/main.js graph show --data-dir "$DATA_DIR" --json
node packages/cli/dist/main.js daemon status --data-dir "$DATA_DIR" --json

node packages/cli/dist/main.js program export \
  --program frontend-interview --output "$TMP/exported.json" --data-dir "$DATA_DIR"
node packages/cli/dist/main.js program check "$TMP/exported.json" --data-dir "$DATA_DIR" --json

kill "$DAEMON_PID"
wait "$DAEMON_PID" || true
rm -rf "$TMP"
```

Expected: lint exits `0`, check reports two created concepts, the first apply exits `0` with
`unchanged: false`, the second reports `unchanged: true`, export writes the canonical document,
and checking the exported file reports `2 unchanged` with no changes. Stopping the daemon and
running `program apply` again exits `3` (`daemon.unavailable`) without modifying any state file.

## Managed task mode

Daemon-managed LLM tasks use the provisioned `ophinion` CLI with a task-scoped credential instead
of the owner runtime token. Task mode is active whenever either environment marker is present,
including when it is empty or only one of the pair is set:

| Environment variable    | Meaning                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `OPHINION_TASK_MCP_URL` | Per-task internal MCP endpoint URL (`http` or `https`, without embedded auth).    |
| `OPHINION_TASK_TOKEN`   | Per-task bearer token for that endpoint; revoked when the task ends or is denied. |

Both variables must be non-empty. Missing, empty, malformed or unauthorized task configuration
fails with exit `3` and never falls back to `<dataDir>/runtime/token`, `--data-dir` or the owner
endpoint. In task mode the CLI never reads or writes owner runtime files.

### Task-mode CLI behavior

- `program lint` remains fully offline and does not inspect task or owner credentials.
- `program check`, `program apply`, `program export` and `graph show` call the per-task MCP endpoint
  over HTTP JSON-RPC (`POST` with `Authorization: Bearer <token>`, `Content-Type: application/json`,
  body `{ "jsonrpc": "2.0", "id": <id>, "method": "tools/call", "params": { "name": <wire tool>, "arguments": <args> } }`).
  Requests use a bounded 10-second timeout; network failures and timeouts report the task endpoint
  as unavailable.
- `daemon status` is owner-only and is refused in task mode with exit `3` and error code
  `task.owner_only` without contacting the owner daemon or reading owner files.
- Tool result content is MCP text content containing JSON:
  - check: `{ "ok": true, "document": <document>, "diff": <diff> }` or
    `{ "ok": false, "diagnostics": [...] }`.
  - apply: `{ "ok": true, "document": <document>, "diff": <diff>, "summary": <summary>, "transaction": { "status": "accepted", "syncId": <id> } }`,
    `{ "ok": false, "diagnostics": [...] }` or `{ "ok": false, "error": { "code", "message", "domainCode"? } }`.
  - export: `{ "ok": true, "document": <document> }`.
  - graph: `{ "ok": true, "concepts": [...], "count": <n> }`.
- CLI arguments map to tool arguments as `{ "document": <validated document> }` for check/apply,
  `{ "program": <id> }` (optional) for export and `{}` for graph.

### Tool names, grants and policy

Task-mode calls target the token-gated `program.authoring` core tool group, which is disabled by
default and requires the task to have the program authoring tool grant plus workspace access. The
CLI addresses wire tool names; the daemon registers them as core tools:

| CLI command      | Wire tool name        | Daemon tool name |
| ---------------- | --------------------- | ---------------- |
| `program check`  | `core_program_check`  | `program.check`  |
| `program apply`  | `core_program_apply`  | `program.apply`  |
| `program export` | `core_program_export` | `program.export` |
| `graph show`     | `core_program_graph`  | `program.graph`  |

Check, apply, export and graph calls remain subject to the task's grant, preapproved/ask/deny
permission policy, deadlines, budgets, audit recording and token revocation. A denied, timed-out or
revoked call leaves daemon state unchanged; after revocation the endpoint returns HTTP 401 or an
unauthorized tool error.

### Exit status mapping and error isolation

- Local parse or validation failure, tool diagnostics: exit `1`.
- Daemon refusal or conflict error (`conflict`, `rejected`, `not_found`, or a domain code):
  exit `2` with the domain code when supplied, otherwise `task.<code>`.
- HTTP 401/403, permission denial, revoked or invalid token, network failure or timeout:
  exit `3` with `task.unauthorized`, `task.permission_denied` or `task.unavailable`.
- Malformed protocol responses, JSON-RPC errors or internal tool failures: exit `4` with
  `task.protocol_error` or `task.internal_error`.
- Error messages are bounded, secret-free and contain no stack traces. Task tokens are never
  printed, even if an endpoint echoes them in a failure message.

### Shipped skill

The authoring guidance is shipped at `packages/cli/skill/SKILL.md` and matches the
`PROGRAM_AUTHORING_SKILL` constant exported by `@ophinion/program`. Managed workspaces provision
the same text at `.ophinion/skills/program-authoring/SKILL.md` alongside the CLI shim.

## Chat program generation

### From a conversation

With tutoring enabled for the selected model, describe the goal, constraints and gaps in a normal
message, even in a new chat. For example: “I have two weeks before a JavaScript interview and I
struggle with asynchronous code. Help me build a study program.” If the goal is ambiguous, clarify
it in chat. Check the goal in the offer before choosing **Generate**. This authorizes a separate
model request using the offered goal and captured model. Neither the conversation nor generation
changes the learning graph.

Follow progress in the conversation. You can cancel a running request or return after reconnecting
without submitting it again. Review the topics, concepts, prerequisites and proposed graph changes.
Request a revision with instructions, reject the proposal, or apply the version you reviewed. If
the material changes before application, review the refreshed differences before confirming again.
Apply a tutor proposal from its review card, not from a slash command. After applying, choose
**Check my level** or **Start learning** in the same workspace. Applying a program grants no credit.

### Slash commands

The chat composer exposes a Paseo-style slash command palette. Start a draft with `/` to discover
registered commands; `/program` generates a reviewable program proposal from a goal or the active
chat.

### Commands

| Command                  | Behavior                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `/program <goal>`        | At home or in a new local session, generate a proposal from the goal text (opens a local session).        |
| `/program [instruction]` | In an active saved chat, generate a proposal from chat goal, recent transcript and optional instructions. |
| `/program show [id]`     | Show the latest generation or a specific generation: status, source, concept counts and diff summary.     |
| `/program status [id]`   | Alias for `show`.                                                                                         |
| `/program list [limit]`  | List recent generations, newest first (`1`–`50`, default `10`).                                           |
| `/program apply [id]`    | Apply a ready generation (or the latest ready one) through the atomic program transaction.                |
| `/program reject [id]`   | Reject a ready generation (or the latest ready one).                                                      |
| `/program cancel [id]`   | Cancel an active generation (or the latest active one).                                                   |

In an active saved chat session, `/program <instruction>` generates from the chat's goal and recent
transcript. On the home composer (no active saved chat session), `/program <goal>` creates a new
local session and generates from the goal text after the command; `/program` with no goal returns a
local reason without creating a session. Subcommands (`show`, `status`, `list`, `apply`, `reject`,
`cancel`) work from any session, including home and local sessions. Generation needs a usable
selected model, a configured compatible provider, the chat/LLM caller grant,
and a reachable daemon. Unknown slash-prefixed messages such as `/notes` are sent as ordinary chat
text.

Command invocations and their results are shown in the active transcript but are not written into
daemon chat history. Generation records are durable in `daemon.db`; use `/program show` or
`/program list` after a reload or from another client to retrieve them. `show`/`status` without an
identifier uses the newest generation; `apply`/`reject` without an identifier use the newest ready
generation; `cancel` without an identifier uses the newest active generation. Applying updates the
live graph and plan through the normal learning sync path and does not reload the workspace.

### Generation lifecycle

A request is stored as a durable `program-generation` record with status `queued`, `running`,
`ready`, `failed`, `cancelled`, `applied` or `rejected`. It runs as a bounded LLM gateway task
using purpose `program-generation`, structured output validation and the current graph as context
so existing concept identifiers can be reused. The prompt includes the program schema and rules:
self-contained prerequisites, no evidence or plan fields, at most `512` concepts and `512 KiB`.

- Goal text is limited to `8,000` characters, material text to `24,000` characters (optional title
  up to `256`), and additional instructions to `4,000` characters. Inputs are redacted before
  storage and provider use.
- A structurally valid response that fails semantic program validation gets at most one automatic
  repair attempt carrying the diagnostics. If validation still fails the record becomes `failed`
  with `program_invalid_output` and bounded diagnostics.
- A provider, budget, grant, deadline or cancellation failure leaves the record `failed` or
  `cancelled` with a bounded safe error; raw provider bodies, prompts, secrets and stack traces are
  not stored or displayed.
- Generation never applies itself. A `ready` proposal carries the validated document and a diff
  against the live graph (`created`, `updated`, `unchanged`, prerequisite changes). `apply` uses
  the existing atomic learning program transaction, leaves unlisted concepts and learning evidence
  untouched and records normal program provenance. Graph refusal keeps the record `ready`; a
  repeated `apply` on an applied record returns the same applied result without appending a second
  program event.
- Interrupted submissions fail explicitly after restart, while active gateway tasks reconcile from
  their task record. Pressing Stop while generation runs cancels the associated gateway task.

## Learning presentation documents

An authorized tutor presents an exercise with `learning.present` by adding an optional
`document` argument to the existing presentation fields:

```json
{
  "version": 1,
  "source": "<Exercise>...</Exercise>"
}
```

`source` is a strict, literal JSX-like fragment, not arbitrary JSX or HTML. The daemon parses it
into the versioned `LearningDocument` projection, validates the result against the shared
`LearningDocumentSchema` and publishes only the normalized blocks. The client receives the
widget reference for each specialist block, but no authoring text, local option ids or private
grading fields.

For a diagnostic check, use `mode: "question"` and `diagnostic: true`. Reviews and diagnostics
start without an example or a solution. For new material and relearning use `mode: "explain"`
with an explanation in Markdown, an Example and a distinct question in the final Markdown block.
The document supplies the presentation text. Omit the separate `text`, `example` and `question`
arguments; they cannot add anything the learner would not see in the document.

### Grammar

The root is exactly one `<Exercise>...</Exercise>` with no attributes. Its children are block
elements in reading order, separated by optional whitespace:

| Element                                | Attributes                 | Children and meaning                                                                                                                     |
| -------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `<Markdown>text</Markdown>`            | none                       | Formatted Markdown text. Required at least once.                                                                                         |
| `<Example>text</Example>`              | none                       | Optional worked example, rendered as Markdown text.                                                                                      |
| `<Hint />`                             | none                       | Empty host action requesting clarification.                                                                                              |
| `<Reveal />`                           | none                       | Empty host action revealing the existing explicit reference.                                                                             |
| `<Submit />`                           | none                       | Empty host action resolving the one response group. Required exactly once.                                                               |
| `<Continue />`                         | none                       | Empty host action requesting progression after explicit confirmation.                                                                    |
| `<Input />`                            | optional `label`           | Empty short-answer response group targeting the shared composer (up to 256 characters).                                                  |
| `<Answer />`                           | optional `label`           | Empty extended-answer response group targeting the shared composer (up to 4,096 characters).                                             |
| `<Choice>...</Choice>`                 | optional `label`           | Single-choice response group containing 2–8 `<Option>` children.                                                                         |
| `<MultiChoice>...</MultiChoice>`       | optional `label`           | Multiple-selection response group containing 2–8 `<Option>` children.                                                                    |
| `<Ordering>...</Ordering>`             | optional `label`, `widget` | Ordering response group containing 2–8 `<Option>` children; requires an available `ordering` widget.                                     |
| `<Matching>...</Matching>`             | optional `label`, `widget` | Matching response group with 2–8 `<Option>` left items and the same number of `<Target>` items; requires an available `matching` widget. |
| `<CodeTrace>text</CodeTrace>`          | optional `label`, `widget` | Static inert code trace body; requires an available `codeTrace` widget.                                                                  |
| `<Option id="local-id">label</Option>` | `id` required              | One labeled option; `id` is a local authoring key, never a public display id.                                                            |
| `<Target id="local-id">label</Target>` | `id` required              | One labeled matching target; `id` is a local authoring key.                                                                              |

An Exercise MUST contain at least one `<Markdown>` block, exactly one response group (`Input`,
`Answer`, `Choice`, `MultiChoice`, `Ordering` or `Matching`) and exactly one `<Submit />`, with
Submit after the response group. It MUST NOT contain a nested `<Exercise>`. `<Example>` is optional.
Each host action (`Hint`, `Reveal`, `Submit`, `Continue`) MUST appear at most once.
`<Hint />`, `<Reveal />`, `<Submit />`, `<Continue />`, `<Input />` and `<Answer />` have no body;
these elements are self-closing or explicitly empty.

Group labels default to `Choose one`, `Choose all that apply`, `Order the items`,
`Match each item to a target`, `Short answer`, `Your answer` and `Code trace` when omitted. An
explicit `label` MUST be nonblank. Option and target ids MUST be unique across the whole document
and match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; option labels MUST be distinct within a group, and
matching targets MUST be distinct. The daemon maps local option and target ids to opaque ids
derived from the committed message identity and block path, and freezes option order.

Element and attribute names are case-sensitive. Attribute values MUST be quoted with double or
single quotes; boolean attributes, unquoted values, duplicate attributes, unknown attributes and
unknown elements are rejected. In particular, `correct`, `answer`, `solution`, `key`, `criteria`,
`explanation`, `rubric`, `hidden`, `style`, event handlers and other private or presentation
attributes are invalid.

### Escaping and safe content

The literal grammar rejects expressions, spreads, imports, raw HTML, custom styles and script.
Raw `{`, `}` and `<` are not allowed in text or attribute values. Use numeric character references
for braces, angle brackets and any other escaped character, for example `&#123;` or `&#x7B;` for
`{`, `&#125;` for `}`, and `&#60;` for `<`. Numeric references are decoded to literal characters in
the normalized text; raw `>` and ordinary ampersands remain literal. For example, math and inert
code use `$\frac&#123;1&#125;&#123;2&#125;$` and `const x = &#123; a: 1 &#125;;`.

Markdown and Example text is checked before publication: raw HTML or processing instructions
outside fenced code blocks and inline code spans are rejected, and every link, image and reference
destination MUST be an absolute `https://` URL. Other schemes (`javascript:`, `data:`, `file:`),
relative paths and malformed links are rejected. Content inside fenced code blocks and inline code
spans remains inert literal text and is never executed. The shared Markdown renderer still applies
its untrusted-content destination policy on the client. The same destination checks apply to
labels. CodeTrace displays literal text and never runs code.

### Bounds and validation

- Source and normalized serialized document are each at most `32 KiB` UTF-8.
- At most `64` element nodes (including `Exercise`, `Option` and `Target`) and depth `6`.
- Block text and labels are at most `4,096` characters; `Input` responses are at most `256`
  characters and `Answer` responses are at most `4,096` characters.
- Choice, MultiChoice, Ordering and Matching require `2–8` distinct options. Matching requires the
  same number of targets. Any valid selection must fit in a 4,096-character numbered answer.
- Duplicate ids, duplicate labels, conflicting response groups, duplicate Submit targets, raw
  control characters and blank text or labels are rejected. Nothing is truncated or repaired.
- The daemon applies its text redaction to all published text and labels. Invalid input throws a
  bounded static error through the normal tool loop; a repair consumes the existing budget and no
  partial document or active control is published.

Specialist elements resolve against the client's allowed `owner/name@1` widget ids supplied in the
conversation turn's `widgets` (for example `ai-tutor/Ordering@1`, `ai-tutor/Matching@1`,
`ai-tutor/CodeTrace@1` or an installed third-party widget such as `demo/Pairing@1`). A bare tag
still resolves by exact widget name and verifies the widget's registered kind when availability
metadata is supplied: `<Ordering>`, `<Matching>` and `<CodeTrace>` accept only widgets whose kind is
`ordering`, `matching` and `codeTrace` respectively.

To use a differently named installed widget, set the optional `widget` attribute on the specialist
element to the exact permitted reference, for example
`<Matching widget="demo/Pairing@1">...</Matching>`. The element still declares the expected kind,
so `<Matching>` accepts only a widget registered as `matching`; an explicit reference to a widget
with another kind, a missing registration, an invalid kind or a reference not present in the turn's
allowed `widgets` is rejected. A bare tag whose name matches several allowed widgets is ambiguous and
must be resolved with an explicit `widget` attribute. A missing, incompatible or ambiguous
specialist widget is rejected; basic documents need no specialist widgets. Listing a widget never
grants tool or interaction capabilities.

### Examples

Basic single choice:

```jsx
<Exercise>
  <Markdown>Which term grows more slowly?</Markdown>
  <Choice>
    <Option id="linear">$n$</Option>
    <Option id="log">$\log n$</Option>
  </Choice>
  <Submit />
</Exercise>
```

Matching with an available `ai-tutor/Matching@1` widget:

```jsx
<Exercise>
  <Markdown>Match each function to its growth class.</Markdown>
  <Matching label="Match each function">
    <Option id="linear">$n$</Option>
    <Option id="log">$\log n$</Option>
    <Target id="linear-class">Linear</Target>
    <Target id="log-class">Logarithmic</Target>
  </Matching>
  <Submit />
</Exercise>
```

Matching with a differently named installed `matching` widget requires an explicit qualified
reference:

```jsx
<Exercise>
  <Markdown>Pair each sequence with its limit.</Markdown>
  <Matching widget="demo/Pairing@1" label="Pair the items">
    <Option id="harmonic">$1/n$</Option>
    <Option id="geometric">$1 - 1/2^n$</Option>
    <Target id="zero">$0$</Target>
    <Target id="one">$1$</Target>
  </Matching>
  <Submit />
</Exercise>
```

Static code trace with a short answer and an available `ai-tutor/CodeTrace@1` widget:

```jsx
<Exercise>
  <Markdown>Trace the callback order for `x = &#123; value: 1 &#125;`.</Markdown>
  <CodeTrace label="Callback order">const x = &#123; value: 1 &#125;;
queueMicrotask(() => log(x));</CodeTrace>
  <Input label="Predict the order" />
  <Submit />
</Exercise>
```

## Exercise bank authoring

Questions can be written manually, brought in with a source locator, or generated with consent.
Saved questions are durable and versioned; stored questions are inert and never run code or call
a model on their own.

### Drafts and provenance

- A draft targets a current concept and chooses a mode (`recall`, `diagnostic`, `explain`,
  `code_reading`) and a format (`answer`, `choice`, `multiChoice`, `ordering`). Unknown fields are
  rejected.
- Prompts use Markdown up to 4096 characters. A reference or rubric is required (1–2048
  characters). Reasoning prompts are optional (1–3, each up to 300 characters); hint, worked
  solution and scaffold are optional (each up to 1024 characters); a source locator is optional
  (up to 300 characters).
- Answer questions have no options or key. Choice, multi-choice and ordering questions have 2–8
  distinct options of up to 200 characters and a non-empty key of 1-based option indices: one
  index for single choice, a non-empty distinct subset for multiple choice, and every option once
  for ordering.
- Prompts, references, options, reasoning prompts, help text and source locators allow safe
  Markdown only. Raw HTML, encoded markup, event handlers, script URLs and non-HTTPS links are
  rejected outside code spans and fenced blocks. Code fences display literally and are never
  executed. Secrets are redacted before storage, and rejected drafts are never truncated or
  repaired.
- A manual question without a source locator is `manual`; one with a source locator is `sourced`.
  Generated questions are `generated` and may never claim a source, interview or textbook
  provenance. Editing cannot add a source to a generated question or remove a source from a
  sourced one.
- Question matching ignores whitespace differences in concept, mode, format, prompt and options.
  Duplicate prompts are rejected in saves, generated batches and across active questions. Editing
  only the answer key, reference, reasoning prompts, hint, worked solution, scaffold or source is
  allowed because the prompt is unchanged, while saving an identical draft again is rejected.
  Saving and batch generation are all-or-nothing: a rejected item leaves nothing behind.

### Authoring the reference

The reference or rubric is the review and feedback anchor. To address predictable mistakes, add
lines in this form:

`Misconception: cue one | cue two => Targeted hint text`

- Each line gives one or more alternative cues separated by `|`, followed by `=>` and the targeted
  hint for that misconception.
- Use whole-phrase cues of up to 120 characters each, and keep the targeted hint to 512 characters
  or fewer.
- Add up to 8 misconception lines per reference.
- Place misconception lines outside fenced code blocks. Code blocks are treated as literal
  content and are not parsed for cues or hints.

### Revisions, review and withdrawal

- Each question keeps immutable revisions. Editing uses a question-and-revision reference for the
  latest revision and creates the next approved revision; an outdated reference is refused. An
  edit cannot move a question to another concept. If a linked concept is removed or changes
  version, affected questions become `stale`, stop appearing in new sessions and delivery, and can
  be revalidated by editing while the concept still exists.
- Manual saves are approved immediately. Generated batch questions start as `candidate` and become
  reusable only after explicit approval; unreviewed candidates are never selected or delivered.
  One-off generated questions are `private` to their session: only that session can list, read or
  approve them, and they do not enter the shared bank until approved. Saving cannot bypass review
  or promote a candidate or private question.
- Approving a candidate, private or disputed question requires explicitly inspecting that exact
  revision. Merely displaying a question counts as exposure, not inspection, and does not permit
  approval. Inspection also counts as exposure, and both survive approval and later edits.
  Displaying selected questions does not mark them inspected.
- Seeing a solution is tracked separately from exposure: a revision counts as seen once it is
  inspected or its solution is explicitly released (practice feedback/reveal or test-summary
  release). Question display alone does not count as seeing a solution. Edits inherit seen state
  and the caller combines it with recorded assistance when labeling a confirmed repeat.
- Retiring removes every revision of a question from use, and earlier references stop working.
  Retiring a sourced question also withdraws its source: it disappears from lists, selection,
  inspection and delivery, and visible results use the safe placeholder `Source withdrawn` instead
  of the original prompt or attribution. Disputing a question hides it from selection and delivery
  until it is freshly inspected and approved; historical seen state remains. During an assessment,
  a disputed pinned question may still be revalidated only while its concept is current. Private
  criteria never appear in bank listings, and withdrawn sources are omitted entirely.
- Retrying the same save or generation request returns the original result without duplicate rows;
  reusing the request identifier for a different payload is refused. Retrying an earlier save after
  source withdrawal never recovers the original prompt or attribution.

### Selection and visibility

- Bank listings return at most 100 latest questions per page, include candidates and approved
  questions, show private summaries only to their owning session, and omit withdrawn sources.
  Summaries never contain options, keys, references or reasoning. Reading an approved or
  same-session private question ignores the study schedule so past pinned results and test reviews
  remain readable while the concept is current.
- Selection requires a bounded positive count and chooses only the latest approved, current
  questions eligible for study. Unseen questions come first; exposed repeats appear only when
  repeats are requested. With guided mode, each exposure group prefers questions that have both
  worked and scaffold content, then one of them, then neither. Excluded references are skipped,
  and an empty result falls back to labeled repetition, manual recall or consented generation.
  Starting a question requires the latest revision, approved or same-session private, current for
  its concept, not retired, disputed or withdrawn, and eligible for new study.
- Errors are bounded and never include answer keys, reference text, raw provider output or secret
  values.
