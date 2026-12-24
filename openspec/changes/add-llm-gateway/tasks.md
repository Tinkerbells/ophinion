# Tasks

## 1. Setup, toolchain and provenance (orchestrator)

Ownership: orchestrator owns root files, package manifests/exports, lockfile, shared configuration and `THIRD_PARTY_NOTICES.md`. Shared steps run before subagent work; no implementation code is written during planning.

- [ ] 1.1 Confirm the direction and system-design amendments for model tool calling, web/MCP/harness tools and the no-user-code-execution boundary are present. Establish the pinned dependencies once in the daemon package for JSON Schema validation, MCP transport and HTML text extraction, and add package/export/tsconfig entries according to `design.md` section 11. Verify `pnpm install` succeeds, `pnpm --filter @ophinion/protocol run typecheck`, `pnpm --filter @ophinion/daemon run typecheck`, `pnpm --filter @ophinion/client run typecheck` and `pnpm run format:check` pass on the new configuration.
- [ ] 1.2 Audit provenance: confirm no Paseo source files were copied, or that every adapted file carries the Apache-2.0 copyright/modification header and the Paseo version/commit is recorded in `THIRD_PARTY_NOTICES.md`; confirm no Paseo brand assets or session/relay/app code are included. Verify with a file-list/rg command and record the result.

## 2. Protocol LLM contract (protocol subagent)

Ownership: `packages/protocol/src/llm/**` and protocol package tests only. Preserve the zero-Zod descriptor boundary and structural schema conventions.

- [ ] 2.1 Implement zero-Zod descriptor and error modules: provider types/config fields, capabilities, catalogs/pricing, task request/result/status, tool definitions/calls/results, tool policies/grants, workspace ids, MCP server configs, sync projection DTOs and stable error codes/envelope helpers. Add tests for derived types, error code helpers and absence of Zod runtime imports in descriptor/errors. Verify `pnpm --filter @ophinion/protocol run typecheck` and targeted protocol tests pass.
- [ ] 2.2 Implement structural Zod schemas and factories for all wires: provider config mutations and non-secret snapshots, routing/tool policies, task submission/query/cancel, tool calls/results, MCP server config/status/catalog, web config, sync snapshots/deltas and error envelopes. Add tests for valid round-trips, malformed/unknown variants, bounded limits, secret fields excluded from snapshots and structural-only schemas. Verify targeted protocol tests pass.
- [ ] 2.3 Add sync resource descriptors `llm.providers`, `llm.toolSources`, `llm.routing` and package export integration tests. Verify `pnpm --filter @ophinion/protocol run typecheck` and all protocol LLM tests pass; report any deviation from existing sync conventions.

## 3. Provider registry, configuration, secrets and settings stores (daemon subagent)

Ownership: `packages/daemon/src/llm/{registry,config,secrets,mcp,web-tools}.ts` and tests. Do not add HTTP/harness adapters here.

- [ ] 3.1 Implement `ProviderRegistry` and `ProviderConfig` validation: type registration seam, duplicate-type `conflict`, bounded registrations, multiple configurations per type, enable/disable, field-specific validation, fixed-shape capabilities and config serialization. Add tests for test-provider registration, validation errors, duplicate type, multiple configs and capability derivation. Verify targeted daemon tests pass.
- [ ] 3.2 Implement file-backed `ConfigStore` and `SecretStore`: atomic writes, 0600 secret file, disabled/world-readable handling, reload, config/secret separation and presence-only views; injectable data dir and error reporting. Add tests for persistence, permissions, reload, atomic failure and secret redaction helper. Verify targeted tests pass.
- [ ] 3.3 Implement MCP server and web-tool configuration persistence/validation: stdio and HTTP server configs, secret references, enable/disable/remove, bounded counts, web search backend settings and `allowPrivateNetwork` consent flag. Add tests for validation, secret references, persistence and duplicate/unknown mutations. Verify targeted tests pass.

## 4. Model-API adapters (daemon subagent)

Ownership: `packages/daemon/src/llm/providers/{openai-compatible,anthropic,ollama}.ts` and adapter tests. Use injected `fetch`; never log secrets or raw bodies.

- [ ] 4.1 Implement canonical model-API request/response mapping and the OpenAI-compatible adapter: base URL/headers/optional key, model discovery where available, messages, structured output, tool definitions/tool calls/tool results, streaming aggregation, usage/pricing mapping, status and abort. Add fake-fetch tests for catalog, structured output, tool calling, usage, auth/rate-limit/server errors, abort and redaction. Verify targeted tests pass.
- [ ] 4.2 Implement the Anthropic adapter: messages API mapping, tools/tool_use/tool_result blocks, structured output, usage, errors, status and abort. Add fake-fetch tests for tool use round-trip, schema response, usage, errors and redaction. Verify targeted tests pass.
- [ ] 4.3 Implement the Ollama adapter: native `/api/tags` discovery, `/api/chat` generation, no required key, tool calling where supported, usage/errors/status and abort. Add fake-fetch tests for discovery, chat, tool calling, missing model, unreachable server and streaming aggregation. Verify targeted tests pass.
- [ ] 4.4 Add shared adapter contract tests: capability advertisement consistency (tool calling per model, pricing/cost presence), error taxonomy mapping, bounded output and no secret/provider-body leakage. Verify all model-API adapter tests pass.

## 5. Harness process runner and adapters (daemon subagent, owns `packages/daemon/src/llm/providers/harness-*.ts`)

Ownership: `packages/daemon/src/llm/providers/{harness-process,claude-code,codex,omp,pi,acp}.ts` and tests. Do not import Paseo session/agent code.

- [ ] 5.1 Implement `HarnessProcess`: injected process port, no-shell spawn, stdin prompt, JSONL/event line parser, bounded stdout/stderr/event buffers, env allowlist, workspace cwd, timeout/abort, graceful-then-force process-tree kill, platform behavior modules and cleanup reporting. Add tests with a fake process port and a real fixture child process for parsing, bounded output, abort, kill tree and exit/error mapping. Verify targeted tests pass.
- [ ] 5.2 Implement Claude Code and Codex harness adapters: command/headless flags, permission-tier mapping (`no_tools`, `workspace`, `host`), tool/browser/network grant mapping, workspace cwd, status/version/auth probes, JSONL event parsing to canonical tool/output/usage events and final result extraction. Add fixture tests for invocation args, event parsing, tool events, missing executable, auth status, timeout kill and unsupported-tier advertisement. Verify targeted tests pass.
- [ ] 5.3 Implement Oh My Pi and Pi harness adapters: headless/RPC modes, permission/tool flags, stream parsing, status and result mapping. Add fixture tests mirroring the harness contract; verify targeted tests pass.
- [ ] 5.4 Implement the generic ACP adapter: stdio JSON-RPC handshake, session creation, prompt delivery, permission request handling (deny unless granted), tool-call event mapping, result/error extraction and process cleanup. Add fake ACP peer tests for handshake, prompt, granted/denied permissions, tool events, malformed protocol and cancellation. Verify targeted tests pass.

## 6. Tool runtime, built-in web tools and MCP sources (daemon subagent)

Ownership: `packages/daemon/src/llm/{tools,web-tools,mcp,mcp-bridge}.ts` and tests.

- [ ] 6.1 Implement canonical `ToolRegistry`/tool bindings: wire-safe names and reverse mapping within a task, category/source tags, bounds on tool count/name/schema, argument schema validation and result cap/truncation. Add tests for alias collisions, unknown tools, invalid arguments, oversized results and task-scoped clearing. Verify targeted tests pass.
- [ ] 6.2 Implement built-in web tools: configurable search backend client, `web_read` fetch + bounded HTML text extraction without script execution, DNS/SSRF guards (scheme, credentials, loopback/private/link-local/metadata, redirect revalidation), byte/time/redirect/concurrency caps, no auth/cookie forwarding and explicit `allowPrivateNetwork` opt-in. Add injected fetch/DNS tests for search results, page extraction, every blocked address class, redirect re-check, oversized response, timeout and concurrency. Verify targeted tests pass.
- [ ] 6.3 Implement MCP manager/client: stdio and HTTP transports, lazy start with bounded process pool, initialize/list/call, tool catalog cache/stale marker, namespaced safe names, argument validation, result mapping/cap, per-call timeout, crash/restart and shutdown cleanup, secret env/header injection isolated per server. Add fake MCP peer tests for discovery, calls, refresh failure, timeout, crash, cleanup and secret isolation. Verify targeted tests pass.
- [ ] 6.4 Implement the harness MCP bridge: daemon-managed stdio MCP server per task exposing only granted gateway tools with a per-task opaque token, rejecting cross-task calls and cleaning up on task end. Add bridge tests for scoped tool discovery/call, cross-task rejection, revocation and cleanup. Verify targeted tests pass.

## 7. Tool permissions, consent and workspace manager (daemon subagent)

Ownership: `packages/daemon/src/llm/{grants,workspace}.ts` and tests.

- [ ] 7.1 Implement tool grant and consent storage: caller `llm.generate`/`llm.tools`, route/task tool policies (web/network, MCP server/tool, browser, core tools, harness tier), default deny, explicit host/network/web consent, max-requested boundary and revocation callback that cancels active tasks. Add tests for every grant boundary, effective-policy intersection, revocation cancellation and persistence/reload. Verify targeted tests pass.
- [ ] 7.2 Implement workspace manager: daemon data-dir root with 0700, ephemeral per-task creation and cleanup, shared workspace id validation/scoping per caller, TTL/count/size bounds, bounded quota scans (`workspace_limit`), stale cleanup on startup and error reporting. Add tests for fresh workspaces, cleanup on success/failure/cancel/shutdown, shared reuse/isolation/rejection, quota exceed, traversal ids and startup cleanup. Verify targeted tests pass.
- [ ] 7.3 Add secret/environment isolation tests: provider secrets only to provider adapter, MCP secrets only to that server, harness env allowlist without daemon/other secrets, redaction of secret values in provider/MCP/harness errors. Verify targeted tests pass.

## 8. Routing, settings commands and sync projections (daemon + client)

Ownership: daemon `routing.ts`, settings/commands and sync projection modules; client `packages/client/src/llm/**`; tests.

- [ ] 8.1 Implement route resolution and validation: default/purpose routes, model validation, tool policy/source existence and grant checks, harness tier advertisement, fallback chain bounds, capability/tool-source matching, `no_compatible_provider`/`unauthorized` decisions and captured task route snapshot. Add tests for every matching/fallback/permission case and config changes affecting only new tasks. Verify targeted tests pass.
- [ ] 8.2 Implement daemon settings request handlers for provider config, secrets, tests, catalog refresh, MCP config/test/refresh, routing, grants/consent, task get/cancel: authorization, validation, atomic updates, safe error mapping and secret non-disclosure. Add handler tests covering all mutating and query actions. Verify targeted tests pass.
- [ ] 8.3 Implement sync projections for `llm.providers`, `llm.toolSources`, `llm.routing` using the existing sequencer/collection/delivery seam, plus thin client typed helpers/resources. Add daemon projection tests and client tests with a fake/sync host for initial snapshot, live update propagation to a second client, secret absence, MCP/provider status changes and unrelated sync continuity. Verify targeted daemon/client tests pass.

## 9. Task persistence, queue and idempotency (daemon subagent)

Ownership: `packages/daemon/src/llm/{task-store,task-queue}.ts` and tests.

- [ ] 9.1 Implement durable `TaskStore`: JSONL WAL with schema version/event kind/checksum, replay to latest state, trailing partial-line tolerance, corrupt-record quarantine, atomic compaction, retention cap/TTL eviction, injectable clock/fs/error reporter and flush. Add tests for restart recovery, partial tail, corrupt middle, compaction, retention bound and write failure reporting. Verify targeted tests pass.
- [ ] 9.2 Implement `TaskQueue`: bounded ring buffer of ready ids, active run map, concurrency cap, retry timers, serialized pump, cancel queued/running, queue_full, restart recovery (queued, interrupted running retry or `llm_interrupted`) and shutdown clearing. Add tests for queue/active caps, ordering, cancellation, timer cleanup, restart states and no unbounded growth. Verify targeted tests pass.
- [ ] 9.3 Implement idempotency index and payload hashing: canonical JSON hash, caller-scoped keys, in-flight/completed replay, conflicting payload `conflict`, independent callers, rebuild/prune with retention. Add tests for all cases and bound after eviction. Verify targeted tests pass.

## 10. Gateway execution, tool loop, budgets, schema and errors (daemon subagent)

Ownership: `packages/daemon/src/llm/{gateway,retry,usage,structured-output,errors,events}.ts` and tests.

- [ ] 10.1 Implement gateway submission and task lifecycle: request validation, caller authorization, dedupe, queue/period checks, task record persistence, guarded status transitions, caller-scoped query/cancel and event notification. Add tests for accepted/rejected submissions, ownership, transitions, cancellation and no mutation of unrelated tasks. Verify targeted tests pass.
- [ ] 10.2 Implement the model tool loop: filter tool definitions by grants/route/task, execute validated tool calls through the tool runtime (web/MCP/bridge), return bounded results or structured tool errors, fail at call cap (`llm_tool_limit`), respect deadline/cancel, and reject unknown tools. Add fake provider/tool tests for tool round-trip, error recovery, invalid args, unknown/unauthorized tool, cap, oversized result and deadline cancel. Verify targeted tests pass.
- [ ] 10.3 Implement harness loop observation: parse and count tool-call events, enforce tool-call cap/deadline, terminate harness process trees on limit/cancel/timeout, and record bounded metadata without arguments/results. Add tests with fake harness process events for cap, cancellation, timeout and private events. Verify targeted tests pass.
- [ ] 10.4 Implement budgets, pricing, cost accounting and period spending cap: deadline, input/output token estimates/caps, provider-reported/configured cost, unknown cost, cost-budget routing, period aggregate, cap stop/reset and bounded overshoot behavior. Add tests for each budget/cap/unknown/rollover case. Verify targeted tests pass.
- [ ] 10.5 Implement retry/backoff and fallback policy: transient classification, bounded attempts/backoff/deadline via injected scheduler/clock, non-transient stop, fallback before output/tool call only, fresh ephemeral workspace and no tool-call replay. Add tests for transient retry, non-transient stop, attempt/deadline cap, fallback before/after output and tool call, and shared vs ephemeral workspace behavior. Verify targeted tests pass.
- [ ] 10.6 Implement structured output validation and repair: bounded JSON Schema subset validation, provider structured mode selection, bounded repair prompts, repair attempt/budget/deadline limits and `llm_invalid_output`. Add tests for valid, invalid-then-valid, exhausted repair, oversized/deep schema and unsupported schema provider routing. Verify targeted tests pass.
- [ ] 10.7 Implement error mapping, redaction, logs and shutdown: provider/MCP/harness/process error mapping, stable envelopes, secret/provider-body/path redaction, privacy-preserving structured logs, graceful shutdown killing harness trees/MCP servers/tool calls, cleaning workspaces, clearing timers and flushing store. Add tests for every error class, redaction, log content and shutdown with active harness/MCP/tool runs. Verify targeted tests pass.

## 11. Review, integration verification and delivery

- [ ] 11.1 Read-only reviewer checks the integrated diff against `proposal.md`, `specs/llm-gateway/spec.md`, `design.md` and `tasks.md`: permissions/consent defaults, tool loop bounds, SSRF guards, secret isolation, error classification, no user/exercise code execution added, no Paseo session/app coupling or brand assets, data-structure bounds, no Singleton/swallowed error, test quality and scope. Verify review report lists findings with file/line and severity; reviewer makes no edits.
- [ ] 11.2 Orchestrator resolves accepted review findings or records accepted risk with rationale, and reruns affected targeted tests/typecheck. Verify every finding has a resolution or explicit accepted-risk note.
- [ ] 11.3 Run integration checks after the last edit: per-package typecheck, protocol/daemon/client targeted LLM tests, then `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run openspec:validate`, final `pnpm run ci`. Exercise named edge cases explicitly: tools disabled by default; web grant missing; private/loopback/metadata URL blocked; MCP server disabled/crash/timeout; model tool call round-trip; tool cap reached; oversized tool result; model without tool calling; harness tiers `no_tools`/`workspace`/`host`; host consent required; revocation cancels active task; workspace cleanup/quota/shared isolation; queue full; restart recovery; idempotent duplicate/conflict; budget/timeout/period cap; unknown cost; schema invalid/repair; retry/fallback policy; provider/MCP secret redaction; structured log privacy. Record passing evidence for each.
- [ ] 11.4 Commit verified work with conventional commits, selective to this change (orchestrator only). Verify `git status` contains no unintended files and commit messages follow conventional commit format.

## Workflow follow-up

- Archive `add-llm-gateway` after green checks and explicit user confirmation, using the OpenSpec archive workflow and validating the archived spec.
- Propose plugin host and capability consent UI as separate changes; do not implement them here.
