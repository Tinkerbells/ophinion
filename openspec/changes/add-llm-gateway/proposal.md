# Proposal

## Why

Ophinion's learning features that use LLMs (chat, program generation, material extraction, answer grading) are plugins that propose work; the core owns secrets, provider access, budgets and durable tasks (`docs/direction.md` sections "Plugin-first" and "v1 scope"; `docs/system-design.md` sections 3 and 6). The direction now includes user-configurable model APIs, local inference and CLI agent harnesses, and models that can call tools such as web search, page reading, built-in browser automation, core and plugin tools, configured MCP tools and harness-native tools under explicit permission policies. Paseo's proven shape for this is a provider registry, a core-owned tool catalog served to agents over an internal MCP endpoint, a browser broker with a host registration seam, and permission requests that can be answered or refused by policy. Without one daemon-owned gateway, every plugin would carry provider-specific clients, keys, tool loops, permission logic, retry logic and budgets, and provider or tool breadth would be impossible to add consistently.

## What Changes

- Add a provider registry and declarative provider contract:
  - built-in adapters for OpenAI-compatible HTTP endpoints, Anthropic HTTP, Ollama (local catalog and chat), headless CLI harnesses (Claude Code, Codex, Oh My Pi, Pi) and generic ACP agents;
  - declarative settings fields with write-only secrets, provider status (`ready`, `unauthenticated`, `not_installed`, `unreachable`, `disabled`), model catalogs and capability declarations;
  - one registration seam so additional providers, including plugin-provided providers, use the same contract as built-ins; no automatic installation or update of provider binaries.
- Add a core tool catalog and internal MCP tool endpoint in the Paseo style:
  - built-in web tools (web search and page reading), built-in browser tools (`browser_*` through a browser broker/host), user-configured MCP servers, core tools and plugin tools registered through one tool seam;
  - one daemon-owned MCP endpoint scoped per task with a per-task capability token (hashed, timing-safe, revoked on task end), serving only the task's granted tool subset with safe names and tool metadata (source, group, category, risk/permission);
  - harness adapters inject that endpoint natively where supported, or bridge it where the harness needs host tools; model-API providers call the same tool catalog in-process through the gateway tool loop;
  - tool groups/daemon tool config, per-provider/route tool policy (`enabled`, `disabledTools`), task-scoped tool cap and safe-name mapping; plugin tool registration seam tested in-process; no automatic installation of MCP servers or tools.
- Add a browser automation broker and hosts:
  - `browser_*` tool family covering hosts, tabs, navigation, snapshots, input, screenshots, uploads, logs, evaluation, scrolling, resizing and tab closing;
  - `BrowserBroker` registry with host selection, per-`browserId` host affinity, bounded pending requests, default 15 s timeouts, structured errors (`browser_no_host`, `browser_host_ambiguous`, `browser_tab_not_found`, `browser_timeout`, `browser_unsupported_command`, …) and cleanup on disconnect;
  - a daemon-managed local browser host using a pinned browser automation dependency (dedicated profile, no user cookies/history, bounded tabs/bytes, workspace-bound tabs) and a connected client host registration seam (`browser_host` capability) so a future desktop/web panel can execute commands without changing the protocol; concrete client transport binding stays with the transport change;
  - browser tools disabled by default; browser group grant plus per-route browser/network grants, elevated grant for `browser_evaluate` and uploads restricted to workspace files.
- Add model tool calling and a daemon tool runtime:
  - expose granted tools to models: built-in web, browser, core/plugin tools, user-configured MCP servers (stdio or HTTP, tools discovered and called by the gateway) and harness-native tools for harness providers;
  - run a canonical tool loop for model-API providers that support tool calling: the model requests a tool, the gateway checks the policy and permission, validates arguments, executes it through the tool runtime, returns a bounded result and continues until a final answer or a limit;
  - allow harness providers to execute their own tools, reach the same core tool catalog through the internal MCP endpoint or bridge, and surface their native permission requests to the gateway;
  - audit observed tool-call events from both loop styles;
  - bound tool loops by tool-call count, per-tool timeout, result size, task deadline and budget; cancel tool runs, browser commands, harness process trees and MCP processes on failure, cancellation or shutdown.
- Add permission policies, prompts and consent:
  - tools disabled by default; require `llm.tools` caller grant, explicit grants per tool source/category (web/network, browser, each MCP server or tool, core tools, plugin tools) and harness tiers (`no_tools`, `workspace`, `host`), with `host` requiring explicit consent;
  - per-route/task Paseo-style `ToolPolicy`: `preapproved` tool references plus `unmatched: "ask" | "deny"` and an optional deny message; a non-preapproved tool call in `ask` mode pauses the task in an explicit `awaiting_permission` state, publishes a bounded permission request through sync and waits for allow/deny (or task deadline), while unattended tasks use `deny`;
  - preapproved MCP/core tools are passed to harnesses natively where supported; harness `permission_requested` events map to the same permission request/response flow; denial messages never blank; revocation cancels active tasks; tasks never exceed route policy.
- Add harness workspaces and tool permissions:
  - the daemon provisions a core-owned workspace per tool-enabled harness task or shared workspace context, passes it as working directory with a cleaned environment and cleans it up on completion, cancellation, timeout or startup;
  - harness permission tiers and separate network/browser grants map to harness flags/modes; adapters only advertise tiers they can enforce and never receive daemon or unrelated provider secrets.
- Add user routing and settings:
  - default provider/model and optional per-purpose overrides plus fallback chains, validated when saved;
  - capability matching, including structured output, streaming, vision, tool calling, web tools, browser tools, MCP tools, core/plugin tools, harness tool use and usage or cost reporting;
  - client-visible metadata, status, non-secret settings, MCP server configuration, browser host status, tool catalog, tool groups, grants, pending permission requests and routing through subscribed sync slices; secrets remain write-only and daemon-only.
- Add a durable, bounded task queue and gateway:
  - authorized callers with an explicit `llm.generate` capability submit bounded tasks with purpose, inputs, optional response schema, capability requirements, tool requirements, tool policy, budget, deadline and idempotency key;
  - tasks are persisted across daemon restarts, deduplicated by caller and idempotency key, cancellable, concurrency-limited and bounded by retention and queue caps;
  - budgets enforce wall-clock time, tokens and cost; a configurable period spending cap stops new spending with an explicit error; cost is recorded when reported or priced and marked unknown otherwise;
  - transient failures retry with bounded exponential backoff; non-transient failures and policy refusals fail immediately;
  - structured outputs are validated against the requested schema with bounded repair attempts;
  - stable structured errors and structured logs without secrets, raw provider bodies, stack traces, prompts, tool arguments, page content or tool results by default.
- Add the gateway's persistence and integration surfaces:
  - daemon-owned stores for provider configuration, secrets, MCP servers, browser host state, routing, tool grants/policies, pending permission requests, task records, cost records and workspace metadata;
  - sync projections for provider settings/status, tool sources/browser hosts, tool groups, permissions and routing.

### In scope

- LLM gateway core, provider registry, built-in HTTP and CLI/ACP adapters, model tool-calling loop, core tool catalog with per-task internal MCP endpoint, built-in web tools, browser broker and local browser host, MCP client, plugin/core tool registration seam, tool policy/permission prompt flow, permission policies, workspace manager and task queue under `packages/protocol`, `packages/daemon` and `packages/client` sync models.
- Durable task queue, cost accounting, harness workspace provisioning and browser tab/session lifecycle for single-user local daemon operation.
- Headless task execution with model tool loops or harness-native tool loops, bounded by permissions and budgets, with interactive permission prompts when policy allows.
- Tests for provider configuration, routing, task lifecycle, budgets, retries, schema validation, web, browser and MCP tools, permission policies/prompts, host broker routing, tool-loop bounds, workspace cleanup, process termination, error mapping and sync visibility.

### Out of scope

- Core-provided shell or local filesystem tools, learning-exercise code execution and user code runners; the app runs no user or exercise code itself. Browser automation is limited to granted browser tools; page scripts run only inside the browser host.
- A visible embedded browser panel UI or browser extension; the broker and host seam are built now, while visible UI arrives with the UI design system milestone.
- OS-level sandboxing of harness, browser or MCP server processes; `workspace` confinement relies on each harness's own permission modes and flags, browser isolation uses a dedicated profile and navigation policy, and `host` mode runs with explicit user consent. A future change may add OS isolation.
- Paseo-style long-lived interactive agent sessions, terminal/PTY ownership, subagents as first-class managed sessions, timeline storage, project workspaces, provider switching inside a session, permission prompt UI and MCP server installation; each task is invoked headlessly and MCP servers are configured by the user.
- Plugin host, plugin SDK, plugin lifecycle, capability consent UI and loading plugin-provided providers or tools; this change defines the registration seams and tests them with in-process registrations.
- Learning-domain prompts, rubrics, schemas and journal integration for program generation, extraction, grading or chat.
- UI tokens, primitives, screens or React components; clients consume settings through sync models only.
- Automatic installation, update or authentication flows for provider CLIs, browser binaries or MCP servers; missing executables/browsers are reported and installation remains the user's external action.
- Paseo's relay, multi-host routing, accounts, access control, tunnels, worktrees, compatibility shims and app state.
- Offline synchronization, multi-user support and streaming generation tokens to clients.

## Paseo provenance and license

Paseo v0.22.4 at pinned commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` is a read-only reference for the provider registry and configuration fields, the core tool catalog served over an internal MCP endpoint with per-session tokens, the browser tools broker and host registration capability, tool metadata/groups/policy, and permission request/response handling. Any file adapted from Paseo keeps the Apache-2.0 copyright and modification notice required by `THIRD_PARTY_NOTICES.md`, which records the pinned commit. No Paseo brand assets, session/timeline/relay code or app state are copied.

## Capabilities

### New Capabilities

- `llm-gateway`: provider configuration and secret isolation, status and catalogs, capability matching, routing, authorized durable task execution, budgets, retries, structured outputs, model tool calling, core tool catalog and internal MCP endpoint, built-in web tools, MCP tool sources, plugin/core tool registration, tool policy and permission prompts, harness workspaces and permissions, structured errors, tool-call audit and client-visible settings.
- `browser-automation`: browser broker and hosts, `browser_*` tool catalog, host registration seam, workspace-bound tabs, browser permission policy, isolation, bounds, structured errors and cleanup.

### Modified Capabilities

None.

## Impact

- `packages/protocol`: provider/task/routing/permission/tool/browser/host/workspace/MCP/settings wire types, structural schemas and stable error codes.
- `packages/daemon`: provider registry, built-in HTTP and CLI/ACP adapters, MCP client, core tool catalog and internal MCP endpoint with token registry, built-in web tools, browser broker and local browser host, tool runtime and model tool loop, permission policy/prompt engine, secret/task/MCP/workspace stores, gateway queue, budgets, permission enforcement and sync projections.
- `packages/client`: sync models for provider settings/status, tool sources/browser hosts, tool groups, pending permission requests, permissions and routing; no direct provider, web, browser or MCP access and no UI.
- Root files: dependency and package configuration changes required by MCP client/server, browser automation, HTML text extraction, process adapters, persistence and workspace management; any new dependency is established once by the orchestrator.
- Existing sync protocol and client engine are reused without changing their contracts.
