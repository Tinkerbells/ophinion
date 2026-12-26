# Tasks

## 1. Program document contract

- [x] 1.1 Create the `@ophinion/program` workspace package with JSON schema version 1 types, bounds (`512` concepts, `512 KiB` bytes), strict unknown-field rejection, and prerequisite rules; verify with unit tests for valid documents, missing/blank fields, duplicate ids, unresolved/self/cyclic prerequisites, evidence-shaped fields and oversize input.
- [x] 1.2 Implement shared `validateProgramDocument`, `diffProgramAgainstGraph` and `buildProgramDocument` functions with stable diagnostic codes and locations; verify unit tests cover new/unchanged/changed concepts, prerequisite diffs, deterministic sorted export, empty export and export round-trip.
- [x] 1.3 Document the program document schema, field bounds, prerequisites and evidence exclusions in `docs/program-authoring.md`; verify the documented example passes `validateProgramDocument` in a test.

## 2. Learning core program apply

- [ ] 2.1 Extend learning protocol descriptors and wire schemas with `program.applied` and the `learning.program` apply transaction; verify protocol schema tests cover valid/invalid events and transaction payloads.
- [ ] 2.2 Extend the learning model reducer and core with atomic program apply: validate via `@ophinion/program`, replace listed concepts and prerequisites together, preserve unlisted concepts and all evidence, record provenance (`program`, `digest`, recorded timestamp), keep state unchanged when the document already matches, and refuse all-or-nothing; verify core/model tests for accepted, refused, evidence-preserving and unchanged cases.
- [ ] 2.3 Add `program.applied` handling across journal parsing, receipts, snapshots and backup: keep reading legacy v1 event lines and v2 envelopes, reject malformed or unknown events without guessing, preserve existing pre-upgrade backup and newer-schema refusal, and replay provenance through snapshots/tail/restart; verify journal and recovery tests plus backup round-trip of provenance.
- [ ] 2.4 Register the `learning.program` transaction in daemon runtime composition, wire live graph and plan projection updates, structured refusals and duplicate-receipt at-most-once behavior; verify daemon runtime integration tests cover apply, live updates, refusals, duplicate retries, replay and unchanged reapply.

## 3. Shared client and program operations

- [ ] 3.1 Add a client learning helper for applying a program transaction and cover request binding, accepted/refused results and retry behavior in client tests.
- [ ] 3.2 Add a shared program-operation service that implements check-against-graph, apply-with-summary and export-from-graph using the shared validator/diff/export and the existing graph snapshot and transaction client; verify unit tests for check diff, no-mutation, apply summary and deterministic export.

## 4. Local `ophinion` CLI

- [ ] 4.1 Create `packages/cli` with the `ophinion` binary, data-directory/endpoint/credential resolution over the local IPC WebSocket handshake, owner-only token reading, and clear unavailable/unauthorized errors without starting a daemon; verify transport tests for authenticated connection, missing daemon, bad token and explicit data directory.
- [ ] 4.2 Implement `program lint`, `program check`, `program apply`, `program export`, `graph show` and `daemon status` with `--json` envelopes, bounded messages and stable exit statuses `0`–`4`; verify command tests cover success, validation failure, daemon refusal, unavailable/auth failure and secret-free output.
- [ ] 4.3 Enforce that the CLI never reads or writes journal, snapshot, database, settings or backup files and that `apply` leaves those files unchanged when the daemon is stopped; verify with a filesystem integration test and code-path inspection test.
- [ ] 4.4 Implement deterministic export to stdout and atomic temp-file replacement for `--output`, with existing target preserved on failure; verify CLI tests cover stdout output, file output, overwrite safety and export round-trip.
- [ ] 4.5 Extend `docs/program-authoring.md` with installation, command reference, JSON output, exit statuses and the lint → check → apply workflow; verify the documented CLI smoke sequence against a temporary daemon.

## 5. Agent skill and task-scoped access

- [ ] 5.1 Add the shipped authoring skill at `packages/cli/skill/SKILL.md` documenting the schema, lint → check → apply loop, error recovery and ban on direct data-file access; verify a test asserts the shipped skill is included with the CLI package and matches the workspace-provisioned copy.
- [ ] 5.2 Implement task-mode CLI detection and per-task MCP endpoint calls for program check/apply/export and read-only graph access using task environment markers, with no fallback to the owner token file and refusal of owner-only commands; verify CLI task-mode tests cover granted calls, ungranted refusal, partial env, revoked token and owner-token isolation.
- [ ] 5.3 Register the `program.authoring` core tool group (`program.check`, `program.apply`, `program.export`, graph read) in the LLM gateway, disabled by default and subject to existing tool grants, permission policy, timeout, budget and audit; verify gateway tests cover no-grant refusal, preapproved apply, ask/deny flow and ledger/audit recording.
- [ ] 5.4 Provision the CLI shim and skill into daemon-managed workspaces only when the task has workspace access and the program authoring grant, passing task-scoped endpoint/token only through the child environment and revoking on task end/cancel; verify tests assert no owner token in workspace files/env/argv/logs and that revocation stops further CLI commands.
- [ ] 5.5 Document managed-task CLI availability, grants and permission behavior in `docs/program-authoring.md`; verify the documented environment variables match the implementation tests.

## 6. Integration verification

- [ ] 6.1 Run the end-to-end CLI scenario against a temporary daemon: generate a sample program file, lint offline, check, apply, inspect graph and plan updates, repeat apply as unchanged, export and re-check; verify exit statuses and JSON results match the documented contract.
- [ ] 6.2 Run `pnpm run ci` and `openspec validate --all`; verify all checks pass with the new package, schema migration/recovery tests and docs included.

## Workflow follow-up

- Archive this change after review and sync its delta specs into the main specs.
