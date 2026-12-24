# Proposal

## Why

Ophinion's learning features that use LLMs (chat, program generation, material extraction, answer grading) are plugins that propose work; the core owns secrets, provider access, budgets and durable tasks (`docs/direction.md` sections "Plugin-first" and "v1 scope"; `docs/system-design.md` sections 3 and 6). The direction now includes user-configurable model APIs, local inference and CLI agent harnesses, and models that can call tools such as web search, page reading, configured MCP tools (for example browser automation) and harness-native tools under explicit permission policies. Without one daemon-owned gateway, every plugin would carry provider-specific clients, keys, tool loops, retry logic and budgets, and provider or tool breadth would be impossible to add consistently.

## What Changes

- Add a provider registry and declarative provider contract:
  - built-in adapters for OpenAI-compatible HTTP endpoints, Anthropic HTTP, Ollama (local catalog and chat), headless CLI harnesses (Claude Code, Codex, Oh My Pi, Pi) and generic ACP agents;
  - declarative settings fields with write-only secrets, provider status (`ready`, `unauthenticated`, `not_installed`, `unreachable`, `disabled`), model catalogs and capability declarations;
  - one registration seam so additional providers, including plugin-provided providers, use the same contract as built-ins; no automatic installation or update of provider binaries.
- Add model tool calling and a daemon tool runtime:
  - expose granted tools to models: built-in web tools (web search and page reading), user-configured MCP servers (stdio or HTTP; tools discovered and called by the gateway, for example browser automation) and harness-native tools for harness providers;
  - run a canonical tool loop for model-API providers that support tool calling: the model requests a tool, the gateway validates grants and arguments, executes it through the tool runtime, returns a bounded result and continues until a final answer or a limit;
  - allow harness providers to execute their own tools and, where supported, reach gateway-exposed tools through a bridge; audit observed tool-call events from both loop styles;
  - disable tools by default; require explicit grants for caller tool use, web or network access, each MCP server or tool, and harness permission tiers (`no_tools`, `workspace`, `host`), with `host` requiring explicit consent;
  - bound tool loops by tool-call count, per-tool timeout, result size, task deadline and budget; cancel tool runs and terminate harness and MCP processes on failure, cancellation or shutdown.
- Add harness workspaces and tool permissions:
  - the daemon provisions a core-owned workspace per tool-enabled harness task or shared workspace context, passes it as working directory with a cleaned environment and cleans it up on completion, cancellation, timeout or startup;
  - harness permission tiers and separate network/browser grants map to harness flags/modes; adapters only advertise tiers they can enforce and never receive daemon or unrelated provider secrets.
- Add user routing and settings:
  - default provider/model and optional per-purpose overrides plus fallback chains, validated when saved;
  - capability matching, including structured output, streaming, vision, tool calling, web tools, MCP tools, harness tool use and usage or cost reporting;
  - client-visible metadata, status, non-secret settings, MCP server configuration, tool grants and routing through subscribed sync slices; secrets remain write-only and daemon-only.
- Add a durable, bounded task queue and gateway:
  - authorized callers with an explicit `llm.generate` capability submit bounded tasks with purpose, inputs, optional response schema, capability requirements, tool requirements, budget, deadline and idempotency key;
  - tasks are persisted across daemon restarts, deduplicated by caller and idempotency key, cancellable, concurrency-limited and bounded by retention and queue caps;
  - budgets enforce wall-clock time, tokens and cost; a configurable period spending cap stops new spending with an explicit error; cost is recorded when reported or priced and marked unknown otherwise;
  - transient failures retry with bounded exponential backoff; non-transient failures and policy refusals fail immediately;
  - structured outputs are validated against the requested schema with bounded repair attempts;
  - stable structured errors and structured logs without secrets, raw provider bodies, stack traces, prompts, tool arguments or tool results by default.
- Add the gateway's persistence and integration surfaces:
  - daemon-owned stores for provider configuration, secrets, MCP servers, routing, tool grants, task records, cost records and workspace metadata;
  - sync projections for provider settings, status, tool sources, permissions and routing.

### In scope

- LLM gateway core, provider registry, built-in HTTP and CLI/ACP adapters, model tool-calling loop, built-in web tools, MCP client, permission policies, workspace manager and task queue under `packages/protocol`, `packages/daemon` and `packages/client` sync models.
- Durable task queue, cost accounting and harness workspace provisioning for single-user local daemon operation.
- Headless task execution with model tool loops or harness-native tool loops, bounded by permissions and budgets.
- Tests for provider configuration, routing, task lifecycle, budgets, retries, schema validation, web and MCP tools, permission enforcement, tool-loop bounds, workspace cleanup, process termination, error mapping and sync visibility.

### Out of scope

- Core-provided shell or local filesystem tools, learning-exercise code execution and user code runners; the app runs no user or exercise code itself. A user may configure an MCP server that exposes tools such as browser automation (or others) under explicit consent; that server is user-configured and trusted like a plugin.
- A built-in JavaScript-capable browser engine; built-in web tools cover search and page reading, while interactive browser automation is enabled through a user-configured browser MCP server.
- OS-level sandboxing of harness or MCP server processes; `workspace` confinement relies on each harness's own permission modes and flags, and `host` mode runs with explicit user consent. A future change may add OS isolation.
- Paseo-style long-lived interactive agent sessions, terminal/PTY ownership, subagents as first-class managed sessions, timeline storage, project workspaces, provider switching inside a session, permission prompt UI and MCP server installation; each task is invoked headlessly and MCP servers are configured by the user.
- Plugin host, plugin SDK, plugin lifecycle, capability consent UI and loading plugin-provided providers or tools; this change defines the registration seams and tests them with in-process registrations.
- Learning-domain prompts, rubrics, schemas and journal integration for program generation, extraction, grading or chat.
- UI tokens, primitives, screens or React components; clients consume settings through sync models only.
- Automatic installation, update or authentication flows for provider CLIs or MCP servers; authentication is reported and sign-in remains the user's external action.
- Paseo's relay, multi-host routing, accounts, access control, tunnels, worktrees, compatibility shims and app state.
- Offline synchronization, multi-user support and streaming generation tokens to clients.

## Capabilities

### New Capabilities

- `llm-gateway`: provider configuration and secret isolation, status and catalogs, capability matching, routing, authorized durable task execution, budgets, retries, structured outputs, model tool calling, built-in web and MCP tools, harness workspaces and permissions, structured errors, tool-call audit and client-visible settings.

### Modified Capabilities

None.

## Impact

- `packages/protocol`: provider/task/routing/permission/tool/workspace/MCP/settings wire types, structural schemas and stable error codes.
- `packages/daemon`: provider registry, built-in HTTP and CLI/ACP adapters, MCP client, built-in web tools, tool runtime and model tool loop, secret/task/MCP/workspace stores, gateway queue, budgets, permission enforcement and sync projections.
- `packages/client`: sync models for provider settings/status, tool sources, permissions and routing; no direct provider access or UI.
- Root files: dependency and package configuration changes required by MCP client, HTML text extraction, process adapters, persistence and workspace management; any new dependency is established once by the orchestrator.
- Existing sync protocol and client engine are reused without changing their contracts.
