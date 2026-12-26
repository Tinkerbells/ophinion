# Proposal

## Why

[`docs/direction.md`](../../../docs/direction.md#the-essence) starts the learning loop with
"goal → concept graph with prerequisites", but today a concept graph can only be built through the
manual graph editor one concept at a time. Program generation is listed as a first-party plugin
capability in [v1 scope](../../../docs/direction.md#v1-scope), and chat, material and goal entry
points all need a cheap, scalable way for an agent to author a graph without bypassing the core's
journal, prerequisite integrity and sync guarantees.

Adding a dedicated model tool for each graph operation would grow the tool surface with every
entity and run every edit as a separate transaction. Instead, an agent can write a declarative
program file, validate it with a local CLI, and apply it through the daemon. The CLI stays a thin
client of the daemon's authenticated runtime protocol, so the core remains the only writer and
records the result in the learning journal.

## What Changes

- Define a versioned declarative program document that describes concepts with titles, optional
  descriptions, topics and prerequisite references. It contains graph definitions only; attempts,
  mastery, schedules and plan state are never authored by a program file.
- Add shared program validation covering document schema, duplicate identifiers, unresolved
  prerequisites, cycles, bounds and empty or malformed fields.
- Let the daemon check a program against the live graph without mutating state, apply it as one
  atomic learning transaction that upserts concepts and prerequisite edges while leaving unlisted
  concepts and all learning evidence untouched, and record provenance for the applied program in
  the learning journal.
- Support deterministic export of the current concept graph as a valid program document.
- Ship a local `ophinion` CLI as an ordinary authenticated daemon client with `program lint`,
  `program check`, `program apply`, `program export`, `graph show` and `daemon status` commands,
  machine-readable JSON output and stable exit codes. It MUST NOT read or write daemon data files
  directly and MUST NOT start a daemon implicitly.
- Ship an agent authoring skill that documents the program format and the lint → check → apply
  workflow for external agents and for daemon-managed LLM tasks. Managed task workspaces receive
  the CLI and skill with a task-scoped credential that obeys the task's granted tools and
  permission policy; the global runtime token is never exposed to a task.
- Keep the manual graph editor and existing graph/attempt transactions unchanged; applied program
  updates appear through the same graph and plan projections and live sync.

## Capabilities

### New Capabilities

- `program-authoring`: declarative program documents, offline validation, check-before-apply diff
  against the live graph, atomic apply with provenance and idempotent behavior, and deterministic
  graph export.
- `daemon-cli`: local owner-facing CLI client over the authenticated daemon endpoint, its commands,
  JSON output and exit codes, daemon-unavailable behavior and prohibition on direct state access.

### Modified Capabilities

- `learning-core`: a program apply transaction and journal event that atomically upsert concepts
  and prerequisite edges, enforce the existing graph invariants, record provenance, leave
  unlisted concepts and evidence untouched, and publish graph/plan updates.
- `llm-gateway`: managed harness workspaces may expose the CLI and authoring skill under a
  task-scoped credential, with program operations mapped to a token-gated tool group and the
  existing permission, audit and revocation rules.

## Impact

Affects a new shared program-document package or module, protocol schemas and transaction
descriptors, the daemon learning core journal/model/projections and runtime composition, a new CLI
package and binary, LLM gateway tool catalog and managed workspace provisioning, a shipped agent
skill asset, unit/integration tests and documentation. The learning journal gains a new event type
with forward-only schema handling and a pre-upgrade backup; existing journals remain readable.

Out of scope: questions, exercises and answer grading; diagnostics generation; session mode
changes; material ingestion; chat-driven generation orchestration and UI; program editing or import
screens; deleting concepts absent from a program file; marketplace, sharing or signing of programs;
direct database or journal access from the CLI; automatically starting the daemon from the CLI;
offline sync and multi-user access.
