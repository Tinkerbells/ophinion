# Proposal

## Why

[`docs/direction.md`](../../../docs/direction.md#the-essence) defines the learning loop as
"goal → concept graph with prerequisites", with material, goal description and chat as three entry
points into that same loop. Program authoring now provides a validated file format, daemon-owned
apply transaction and agent skill, but creating a first program still requires an external agent or
hand-written JSON. The product needs a first-party, durable generation path that turns the current
chat, a goal description or pasted material into a reviewable program proposal without bypassing
the learning journal or silently rewriting the graph.

Users already work in chat; Paseo-style slash commands are the natural place to trigger a
heavyweight action from the composer. `/program` in a chat makes generation discoverable, keeps the
conversation as the source context and preserves the core rule that a proposal is reviewed before
it is applied.

## What Changes

- Add durable program generation requests with bounded goal, material or chat-session sources,
  optional instructions and model routing. Each request becomes a persistent generation record
  tracked through queued, running, ready, failed, cancelled, applied and rejected states.
- Run generation through the existing LLM gateway as a structured-output task with the shared
  program document schema, current graph context, bounded budgets/deadlines and at most one
  automatic semantic repair when the model returns a document that fails program validation.
- Produce a validated, reviewable proposal with the document and a diff against the live graph.
  Applying a ready proposal uses the existing atomic learning program transaction and preserves
  unlisted concepts, evidence, provenance and live graph/plan sync; generation never applies
  automatically.
- Add Paseo-style slash command discovery to the chat composer and implement the core `/program`
  command: generate from the active chat, inspect/list proposals, apply or reject a ready proposal,
  cancel a running one, and show status. Command output is visible in the active transcript while
  durable generation records remain retrievable through the command after reload or from another
  client.
- Keep unknown slash-prefixed text as ordinary chat input, keep generation unavailable without a
  configured compatible provider or chat grant, and never expose raw provider bodies, secrets or
  internal errors.

Out of scope: question/exercise generation, diagnostics generation, material file/URL ingestion or
extraction, chat-history writes for command output, rich proposal cards or editing UI, automatic
application without explicit confirmation, program deletion, plugin packaging of the generation
engine, CLI generation commands, CLI task-mode generation access, offline sync and multi-user
access.

## Capabilities

### New Capabilities

- `program-generation`: durable generation requests from goal, material or chat sources, bounded
  structured generation through the LLM gateway, lazy terminal reconciliation, validation/repair,
  proposal diffing, explicit apply/reject/cancel transitions, idempotency, persistence and safe
  failure reporting.
- `chat-slash-commands`: composer slash-command discovery and filtering, keyboard and touch
  selection, `/program` invocation and subcommands in the active chat, command execution without
  writing command turns to chat history, cancellation and deterministic command result text.

### Modified Capabilities

None. Generation reuses the existing LLM gateway task lifecycle, routing, budgets and structured
output validation, and applies through the existing learning program transaction without changing
their wire or journal contracts.

## Impact

Affects a new daemon program-generation service and its SQLite schema module, LLM settings command
actions and client bindings, protocol program-generation schemas, the chat workspace source, shared
UI composer slash-command primitives and tests. The learning journal schema, chat transcript schema
and sync framing stay unchanged; existing graph and plan projections receive applied proposals
through the current program transaction.
