# Design

## Context

See `proposal.md` for motivation and `specs/llm-gateway/spec.md` and `specs/browser-automation/spec.md` for observable requirements. The sync foundation already provides the protocol envelope, global sync ids, daemon versioned-collection backend, live relay, client store registry and MobX adapter. This change adds `packages/protocol/src/llm/**`, `packages/protocol/src/browser/**`, `packages/daemon/src/llm/**`, `packages/daemon/src/browser/**` and thin client sync consumption; it does not change the sync contract.

The repository has no plugin host, learning domain, UI or LLM code yet. `docs/direction.md` was amended to include a core LLM gateway with user-configured model APIs, local inference and CLI/ACP harnesses, where models can call granted tools: built-in web search and page reading, built-in browser automation through a browser broker/host, core and plugin tools exposed over an internal MCP endpoint, user-configured MCP servers and harness-native tools, all under explicit permission policies. The app runs no user or exercise code itself: code-reading questions such as macro/microtask output order are generated as text or structured quiz data without execution.

Paseo v0.22.4 at pinned commit `24017c51a4a9371c662b3b7636b79ee22b87f4ef` is a reference for provider registries, declarative configuration fields, capability declarations, status/catalog discovery, harness provider kinds (`claude`, `codex`, `omp`, `pi`, ACP providers), MCP configuration, the core tool catalog served over an internal MCP endpoint with per-session tokens, browser automation through a broker and connected hosts, tool metadata/groups/policy, and permission request/response handling. Paseo's session/timeline/workspace/relay/agent-manager code is not copied. Any file adapted from Paseo must keep the Apache-2.0 attribution and modification header required by `THIRD_PARTY_NOTICES.md`; small contracts should be reimplemented in Ophinion style.

## Goals / Non-Goals

**Goals:**

- One daemon-owned provider registry and task pipeline for model APIs and headless harnesses.
- Model tool calling through a canonical tool loop for model-API providers, with built-in web and browser tools, core/plugin tools, user-configured MCP tools and harness-native tools for harness providers.
- A Paseo-style core tool catalog served per task over an internal MCP endpoint, with per-task tokens, safe names, metadata, groups and policy filtering.
- A browser broker with a built-in daemon local host and a connected-client host seam, workspace-bound tabs and Paseo-style `browser_*` tools.
- Paseo-style tool policy and permission prompts: preapproved references, `ask`/`deny` unmatched handling, `awaiting_permission` task state, sync-visible pending requests and allow/deny responses.
- User-configured providers, models, routes, tool sources, tool groups, permission policies and workspaces with secret isolation.
- Durable, idempotent, bounded tasks with budgets, retries, schema validation, structured errors, tool-call audit and cost accounting.
- Client-visible settings through existing sync slices; no client provider, web, browser or MCP access.
- One testing seam per external boundary (HTTP/fetch, DNS, MCP transport, process spawn, browser host, clock/scheduler, filesystem data dir) so behavior is deterministic.

**Non-Goals:**

- Core-provided shell or local filesystem tools, user/exercise code execution, code runners or a tool for executing arbitrary code. Browser page scripts run only inside the browser host for granted browser tools.
- A visible embedded browser panel UI or browser extension. The broker/host seam and browser tools are built now; visible UI arrives with the UI design system milestone.
- OS-level sandboxing of harness, browser or MCP server processes; `workspace` confinement relies on each harness's own permission modes and flags, browser isolation uses a dedicated profile and navigation policy, and `host` mode runs with explicit user consent.
- Paseo-style long-lived interactive agent sessions, timeline storage, terminals, project workspaces, subagent management or provider switching mid-session; permission prompts are supported as task-level requests, while permission prompt UI screens are not part of this change.
- Plugin host loading, capability consent UI, learning prompts/schemas or UI screens; plugin tool/provider registration seams are tested in-process.
- Automatic installation or update of provider CLIs, browser binaries or MCP servers; missing executables are reported and installation remains the user's external action.

## Decisions

### 1. Provider registry and configuration model

Separate **provider types** (adapter implementations registered at the daemon composition root) from **provider configurations** (user instances with their own settings, secrets, model catalog and status). Multiple configurations may use one type, for example two Ollama endpoints or two harness profiles.

```ts
interface ProviderTypeRegistration {
  type: string; // 'openai-compatible' | 'anthropic' | 'ollama' | 'claude-code' | ...
  label: string;
  configFields: readonly ProviderConfigField[];
  validateConfig(config: ProviderConfig): ConfigValidationResult;
  createAdapter(config: ProviderConfig, deps: ProviderRuntimeDeps): ProviderAdapter;
}

interface ProviderAdapter {
  capabilities(config: ProviderConfig): ProviderCapabilities;
  status(config: ProviderConfig): Promise<ProviderStatus>;
  listCatalog(config: ProviderConfig): Promise<ProviderCatalog>;
  createClient(config: ProviderConfig): ProviderClient;
}
```

- `ProviderConfigField` is a discriminated union of `text`, `secret`, `select`, `toggle`, `number` and `command` fields with labels, bounds, defaults and optional `visibleWhen`. Forms are generated from the same schema later; no UI is added here.
- `ProviderCapabilities` is a fixed-shape record/union of booleans/lists: `structuredOutput`, `streaming`, `vision`, `toolCalling`, `harnessTools`, `coreMcpTools`, `toolCategories` (`web | browser | shell | files | mcp | other`), `permissionTiers` (`no_tools | workspace | host`), `usageReporting`, `costReporting`, `modelDiscovery`. `toolCalling` is per-model where the catalog exposes it; a configuration advertises it only if at least one model supports it and an authorized tool source can be provided.
- `CatalogModel` includes id, label, context/output limits, `supportsTools`, optional `thinkingOptions` and optional pricing (`inputPerMillion`, `outputPerMillion` USD). Capabilities are derived from the type, configuration and adapter runtime probe; unsupported modes are never advertised.
- `ProviderRegistry` is a `Map<string, ProviderTypeRegistration>` with a bounded registration count and duplicate-type `conflict`. Built-ins register once in the daemon composition root; the future plugin host calls the same `register` seam. No directory scanning, no module-global registry, no Singleton.
- Configuration validation is field-specific and runs before save. Enabled configurations must have all required non-secret fields; a missing optional secret is reported by status as `unauthenticated`, not as an invalid save unless the field is required.
- Provider configurations are user settings, not domain truth; they live in daemon-owned config storage, never in the sync journal.
- Provider-level tool policy (`tools: { enabled, disabledTools }`) mirrors Paseo's `paseoTools` policy and can only narrow daemon/route grants for that provider.

### 2. Built-in adapters

**HTTP model APIs** (`openai-compatible`, `anthropic`, `ollama`):

- Canonical request/response types in protocol; each adapter maps messages, system prompt, response schema, vision input, max output tokens, stop conditions and tool definitions/tool results to its wire format and back.
- Use injected `fetch`; no new HTTP dependency. Base URL, API key (optional for local endpoints), headers, model and timeout settings come from configuration. Secrets are resolved at call time from the secret store and never logged.
- OpenAI-compatible uses chat completions with `response_format` where the provider advertises support and OpenAI-style `tools` / `tool_calls` where the selected model supports tool calling; Anthropic uses the messages API with `tools` / `tool_use` / `tool_result` blocks and structured tool/JSON output where supported; Ollama uses native `/api/tags` for discovery and `/api/chat` for generation, including tool calls where the model and server support them, with no API key by default. Ollama's OpenAI-compatible endpoint is available through the `openai-compatible` type if needed.
- HTTP status and network errors map to the gateway taxonomy: 401/403 → `llm_auth_failed`; 429 → `llm_rate_limited`; 5xx/network → `llm_unavailable`; request validation → `invalid_request`; malformed tool or structured response goes through schema validation. Raw provider bodies are never returned; only bounded, sanitized diagnostics.
- Usage is read from provider response fields when present; cost is computed only when reported or when pricing is configured. A model that does not support tool calling never receives tool definitions; if a task requires tools, the router does not select it.
- Streaming events (output deltas, tool-call deltas, usage) are aggregated by the gateway; they are not sent to clients in this change. Streaming is optional and only advertised when the adapter/model supports it.
- Model-API providers call the tool runtime in-process: the canonical tool loop invokes built-in web, browser, core/plugin and MCP tools through the same catalog used by the internal MCP endpoint.

**Headless harnesses** (`claude-code`, `codex`, `omp`, `pi`, `acp`):

- A shared `HarnessProcess` runner owns process lifecycle: `spawn(command, args, { cwd, env, stdio, detached })` with no shell interpolation, line-buffered JSON/JSONL parser, bounded stdout/stderr and event buffers, stdin prompt delivery, timeout/cancellation kill and process-tree cleanup. POSIX and Windows kill behavior lives in small behavior-only platform modules; tests inject a fake process port and also cover a real fixture process on the host platform.
- Each harness adapter owns command construction, non-interactive flags, permission-tier flags, tool grants, environment allow-list, event-to-canonical mapping and final result extraction. It discovers status (`version`, auth state, executable presence) but never installs, updates or logs the CLI in. A missing executable reports `not_installed`; missing auth reports `unauthenticated`.
- Claude Code, Codex, Oh My Pi and Pi are invoked headlessly with a prompt and structured event stream (`stream-json`/JSONL/RPC as each CLI supports), the workspace as `cwd`, tools disabled for `no_tools`, harness permission mode/flags for `workspace`, and the user's explicit harness settings for `host`. Only tool/browser capabilities actually supported and enforceable by the detected CLI version are advertised. MCP tools the user configured for the harness are allowed only under the matching tier/grant.
- **Core MCP endpoint attachment:** when the task grants core, browser or plugin tools and the harness supports MCP servers, the adapter attaches the daemon-managed per-task internal MCP endpoint described in §3.1. Where the harness accepts MCP server config (Claude SDK/HTTP initialize, Codex config, Pi config/extension, ACP `session/new`), the adapter supplies the URL and bearer token through the native config mechanism; credentials stay in environment/headers rather than command-line arguments where supported. Where the harness needs host-defined tools (OMP-style RPC), a bridge connects to the internal endpoint and exposes the granted subset as host tools. Adapters that cannot attach MCP or tools are not routable for tasks requiring core tools.
- **Permission requests:** adapters map harness-native permission requests to the gateway permission flow: tool/MCP identity is parsed (`mcp__server__tool`, `mcp_server_tool`, `server.tool`), preapproved MCP/core tools are passed natively where supported, and the daemon returns allow/deny (with a non-blank deny message) to the harness. Under an `ask` policy the task pauses in `awaiting_permission`; under `deny` or unattended tasks the request is refused immediately. Plan/question/host-mode requests without a supported decision are denied with a non-blank message; they are not left hanging.
- Generic ACP runs the JSON-RPC handshake over stdio, creates a session in the workspace with `mcpServers` where the agent advertises support, sends the prompt and maps final text, usage, tool-call events and `session/request_permission` requests into the gateway permission flow. Unsupported permission kinds are denied with a bounded message.
- Adapters emit canonical events: `output` delta (bounded, not sent to clients in this change), `tool_call_started`, `tool_call_finished` (name, category, duration, status), `permission_requested`, `permission_resolved`, `usage` and final/error. Unknown event types are ignored when the stream remains parseable; malformed required framing fails with `provider_protocol_error`.
- Tool events are mapped to categories by adapter tables; if a harness does not report tool events, the adapter cannot enforce the tool-call cap and does not advertise harness tools (time/deadline budgets still apply to every harness).

### 3. Tool runtime, core MCP endpoint and model tool calling

Canonical types:

```ts
interface ToolDefinition {
  name: string; // wire-safe alias, uniquely mapped back to source
  description: string;
  inputSchema: JsonSchema; // bounded subset
  source: ToolSourceRef; // builtin-web | builtin-browser | core | plugin | mcp | harness
  group: ToolGroup; // web | browser | core | plugin | mcp
  category: string; // web, browser, files, shell, other
  requiredGrant: ToolGrantKind;
  outputSchema?: JsonSchema;
}

interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}
interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
  truncated?: boolean;
  image?: { dataBase64: string; mimeType: string };
}
```

**Tool sources:**

1. **Built-in web tools** — `web_search` and `web_read`:
   - `web_search` calls a user-configured search backend (configurable HTTP JSON endpoint, for example SearXNG-compatible or a vendor API with a secret; pinned contract, no default vendor). Without a configured backend, `web_search` is not offered.
   - `web_read` fetches an allowed public HTTP(S) URL with the daemon's fetch, strips scripts/styles, extracts bounded text and metadata (title, final URL) and returns it. It never executes page scripts and never sends auth/cookies. HTML extraction uses a pinned parser/extractor established by the orchestrator.
   - SSRF protection: only `http`/`https`; reject credentials in URLs; resolve hostnames and reject loopback, private, link-local, unique-local, multicast and cloud-metadata addresses (and re-check on redirects); cap redirects, response bytes, decoded text, time and concurrency. An explicit `allowPrivateNetwork` consent setting can relax this for local pages.
   - Both tools require the web/network grant and are bounded by per-tool timeout and result byte cap.

2. **Built-in browser tools** — `browser_*` through the browser broker (§3.2):
   - Catalog: `browser_list_hosts`, `browser_list_tabs`, `browser_new_tab`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_wait`, `browser_type`, `browser_keypress`, `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_screenshot`, `browser_upload`, `browser_select`, `browser_hover`, `browser_drag`, `browser_logs`, `browser_evaluate`, `browser_scroll`, `browser_resize`, `browser_close_tab`.
   - Each has an input/output schema, group `browser`, category `browser`, permission metadata and bounded results (screenshots include a bounded PNG image block; snapshots return structured elements with `@eN` refs and text projection). `browser_evaluate` needs an elevated grant; `browser_upload` reads only workspace files.
   - The browser tool source registers with the same tool registration seam as core/plugin/web tools; tools are offered only when the browser group is enabled and the task is granted browser access.

3. **Core and plugin tools** — registered through one `ToolRegistration` seam:
   - Core tools are registered by daemon modules at composition time; plugin tools are registered by a plugin owner through the same seam when the plugin host exists. Both carry `owner` (core or plugin id), `name`, `title`, `description`, `group`, `scope`, `category`, `requiredGrant`, `inputSchema`, `outputSchema` and `execute(input, context)` where context includes task/caller/workspace/signal/progress.
   - Duplicate names within a group fail registration with `conflict`; registration count, schema depth/size and result size are bounded.
   - Task toolkit contains only registered tools that are enabled by daemon tool groups, allowed by provider/task policy, granted to the caller/route/task, and supported by the provider/harness delivery path. Safe wire names are unique and mapped back to source; unknown names are refused before execution.
   - Plugin tools are authorized by plugin id + tool grant and caller/task ownership. The plugin host itself is a separate change; the seam is exercised with in-process registrations in tests.

4. **MCP tool sources** — user-configured MCP servers:
   - Server config: id/label, transport `stdio` (command, args, env keys) or `http` (URL, headers), declared secrets (stored in the daemon secret store, injected only into that server's env/headers), enabled flag, optional per-tool allow/deny and grant state.
   - A `McpManager` uses the pinned official MCP TypeScript SDK (or a minimal protocol client if the SDK is unsuitable; decided at implementation) for initialize, `tools/list` and `tools/call`. Servers are spawned lazily on first use/refresh with a fixed pool cap (default 8), bounded startup/tool timeouts, bounded result bytes, stderr capture for sanitized diagnostics and process-tree cleanup on close/shutdown. Stdio servers use no shell interpolation and a cleaned environment; HTTP servers use configured headers/secrets only.
   - Discovered tools are namespaced safely (canonical wire-safe names plus a `Map<wireName, { serverId, toolName }>`), cached with keys at most 256 tools per server, bounded TTL, and marked stale when refresh fails. Tool arguments are validated against the discovered input schema before calling; invalid arguments return an error tool result to the model without executing the call.
   - MCP output content is mapped to text/JSON within the result cap; unsupported content types are summarized with metadata. Images/audio are passed bounded only where the target model advertises vision; otherwise summarized.
   - Server crash/timeout marks status failed, kills/restarts the process within bounded attempts, and returns a bounded structured error to the loop; no unbounded retries or process leaks.

5. **Harness-native tools** — executed inside the harness (Claude Code, Codex, OMP, Pi, ACP) under the harness permission tier and grants. The gateway does not execute them; it observes tool-call events, counts them, maps native permission requests into the permission flow and terminates the process tree on limits/cancel. Where the harness supports MCP, it also receives granted core/browser/plugin tools through §3.1.

**Model tool loop:**

- Applies to model-API providers that support tool calling and to any task whose route grants tools. The gateway sends the model the allowed tool definitions with safe names; when the model returns tool calls, the gateway checks the caller/route/task grant, validates arguments against the schema, applies the permission policy (§4), executes the call through the matching source, returns a bounded result/error as a tool message and repeats until the model returns a final answer or a limit is hit.
- Tool calls in one assistant turn execute sequentially in v1 (no parallel tool execution) to keep ordering, permissions and cancellation simple; a failed tool returns an `isError` result to the model within the loop rather than crashing the task. Tool loop errors (`tool_unavailable`, `tool_timeout`, `too_large`, `invalid_request`, `unauthorized`, `permission_denied`, `browser_*`) are stable codes inside the tool result message.
- Tool loop bounds: default max 8 tool calls per task (configurable, hard cap 64), per-tool timeout default 15 s, result cap default 32 KiB of text (truncation marker appended or error returned), all inside the task deadline and budget. Reaching the tool-call cap fails the task with `llm_tool_limit`; exceeding a result cap truncates/marks explicitly.
- Tool sources not granted for the task are not offered to the model at all. A model cannot invent a tool name outside the offered registry; unknown calls return a bounded error and count toward the cap.
- Model tool definitions and results are never logged by default; only source/name/category/duration/status are audited.

**Harness tool loop:**

- The harness runs its own loop; the gateway passes the permission tier, workspace cwd, grants, cleaned environment, permission flow and (where supported) the internal MCP endpoint or bridge. The adapter parses tool events, counts them against the same tool-call cap, and kills the process tree at the cap/deadline/cancel. Arguments/results are not captured in logs by default.
- If the harness is configured with a browser MCP server or its native browser tool, that is under the user's configured tool source/grant; built-in browser tools are available through the internal MCP endpoint when granted.

### 3.1 Core tool catalog and internal MCP endpoint

Paseo exposes its core catalog to sessions through an internal MCP endpoint with a per-session 256-bit token (`agent/mcp-server.ts`, `agent/mcp-token-registry.ts`, `agent/runtime-mcp-config.ts`). Ophinion adapts this idea for per-task tools:

- `TaskMcpTokenRegistry` issues a 256-bit random bearer token per task, indexes tokens by SHA-256 hash (`Map<hash, taskId>`), compares timing-safely, returns the token only to the adapter that needs to attach it, and revokes it on task completion, cancellation, failure or shutdown. Tokens are never persisted in task records or logs.
- The daemon serves a single internal MCP endpoint (mounted by the eventual HTTP/WS transport; handler tests call the handler seam directly) whose request uses `Authorization: Bearer <token>`. The bearer resolves the task/toolkit server-side; requests without a valid token, with a foreign task's token or after revocation fail `unauthorized`. Tokens are passed through headers/environment where a harness supports it; argument/file exposure is feature-gated and never logged.
- A per-task MCP server is created from the task's filtered tool catalog and exposes `tools/list` and `tools/call` only. Tool names are safe aliases mapped to source bindings; calls validate arguments, grants, permission policy and task deadline before executing through the same tool runtime. Malformed requests return bounded MCP errors; task/tool errors are mapped to tool results (`isError`) or MCP errors without leaking internals.
- One catalog implementation feeds the model loop and the MCP endpoint; filtering by tool group, provider policy, route/task grants and tool limits happens once at task start. The endpoint lifecycle is tied to the task's `AbortSignal` and closes on task end.
- Harness adapters attach this endpoint through their native MCP config or a bridge; adapters that cannot attach MCP are not advertised for tasks requiring `coreMcpTools`. Plugin tools later use this same path.

### 3.2 Browser broker, local host and connected hosts

Paseo's browser automation uses a daemon `BrowserToolsBroker` with connected browser hosts (`browser-tools/broker.ts`, `tools.ts`, client capability `browser_host`). Ophinion adapts the broker/host shape and adds a built-in daemon local host so browser tools work without waiting for a UI panel:

```ts
interface BrowserHost {
  readonly hostId: string;
  readonly kind: 'local' | 'client';
  readonly label: string;
  readonly supportedCommands: ReadonlySet<BrowserCommandName>;
  execute(request: BrowserCommandRequest, signal: AbortSignal): Promise<BrowserCommandResponse>;
  close(): Promise<void>;
}

interface BrowserBroker {
  register(host: BrowserHost): () => void;
  listHosts(): readonly BrowserHostInfo[];
  execute(input: BrowserExecuteInput): Promise<BrowserResponsePayload>;
  close(): Promise<void>;
}
```

- **Local host:** a daemon-managed host using a pinned Playwright dependency and Chromium binary established in the daemon dependency setup; runtime never installs or downloads browsers. If the binary or dependency is missing, status reports `not_installed` and commands fail `browser_host_unavailable`. The local host keeps one browser process with isolated contexts per workspace/task, a dedicated ephemeral profile (no user cookies, history, extensions, saved passwords or secrets), bounded tabs per context/workspace (default 8), navigation/scheme policy, screenshot/result byte caps, and process/context cleanup on task end, crash or shutdown. Tests inject a fake browser engine; one real-browser smoke test is feature-gated on browser availability.
- **Connected client host seam:** clients may register through a `browser_host` capability (hostKind, label, instanceId, supportedCommands) using a host ID derived by HMAC from the connection identity (never client-chosen). Commands route to the client over its channel and responses correlate by request ID; the concrete WebSocket transport binding arrives with the transport change, while the broker registration/response interface is tested with an in-process host. Client hosts are trusted client capabilities and still require the same task/route grants and workspace binding.
- **Selection and affinity:** explicit `browserHostId` when provided; otherwise the host bound to the task workspace; otherwise the sole eligible host; multiple eligible hosts fail `browser_host_ambiguous` with the host list. `new_tab` binds the returned `browserId` to its host and workspace; subsequent `browserId` commands route to that host and fail `browser_tab_not_found` if unknown or cross-workspace. Tab IDs are opaque host-generated IDs; cross-workspace access is never allowed via a forged or borrowed browserId.
- **Safety policy:** navigation allows only `http`/`https`; rejects `file:`, `chrome:`, `javascript:`, `data:` and other non-web schemes (`browser_navigation_rejected`); applies the same private/loopback/link-local/metadata destination blocking as web tools with redirect revalidation and an explicit `allowPrivateNetwork` consent; `browser_evaluate` requires an elevated grant; `browser_upload` only reads files inside the task workspace; downloads are disabled unless a future change adds a workspace-download policy; pages never receive daemon secrets, cookies from the user's browser or MCP/provider credentials. Logs omit URLs, titles, page content, screenshots and arguments by default.
- **Bounds and errors:** default 15 s command timeout, bounded pending requests per host/task, bounded hosts (16), tabs (8/workspace), snapshot/log/eval result sizes, screenshot byte cap, concurrent commands per task; structured errors `browser_no_host`, `browser_host_unavailable`, `browser_host_ambiguous`, `browser_tab_not_found`, `browser_tab_limit`, `browser_unsupported_command`, `browser_navigation_rejected`, `browser_timeout`, `too_large`, `browser_limit`, `unauthorized`, `invalid_request`, `internal`. Host disconnect fails pending requests (`browser_no_host`), releases its tabs and marks status; cleanup runs on task end/cancel/deadline/shutdown.

### 4. Permissions, consent and workspaces

**Tool groups and daemon settings:**

- `tools.enabled` plus fixed-shape `groups` for `web`, `browser`, `core`, `plugin` and `mcp` (defaults: `web`, `core` off until configured? Tools are disabled by default overall; browser off by default; groups are separately configurable). Provider/route/task policy can only narrow enabled groups and grants.
- Per-provider policy `tools: { enabled, disabledTools }` and per-task/route policy filter the offered catalog; disabling a tool never widens another grant.

**Tool grants and policy:**

- Caller grants: `llm.generate` (submit any task) and `llm.tools` (use tools). Default denied; revocation cancels active tasks owned by that caller using the revoked grant.
- Source grants on a route/task: `web`/`network` for built-in web tools; `browser` plus `browserEvaluate` for browser tools; `mcp:<serverId>` (or per-tool allowlist) for MCP tools; `core:<toolGroupOrName>` for core tools; `plugin:<pluginId>` (or per-tool allowlist) for plugin tools; harness tier `no_tools | workspace | host`. Default empty; a task may request a subset of route grants and can never exceed them.
- Task/route **tool policy** follows Paseo's `ToolPolicy`: `preapproved` refs (`{kind: "tool", name}` or `{kind: "mcp", server, tool}`) and `unmatched: "ask" | "deny"` with optional `denyMessage`. A tool allowed by grants and preapproved executes immediately. A non-preapproved call under `deny` gets an immediate non-blank denial; under `ask` the task pauses in `awaiting_permission` and publishes a bounded pending request. Unattended/background tasks (including no client able to answer? handled by explicit policy and deadline) default to `deny`; interactive chat routes may opt into `ask`. Preapproved MCP/core tools are also passed natively to harnesses where supported (Claude allowedTools, Codex config, OpenCode ruleset, Pi/ACP equivalents).
- Permission request lifecycle: pending request has id, taskId, source, tool/MCP identity, bounded sanitized arguments preview (no secrets, no unbounded payload), actions (allow/deny), createdAt, expiresAt. One task may have bounded concurrent pending requests (default 1, hard cap 4) and the daemon a bounded pending map (default 256). The request is persisted for visibility and published through the `llm.permissions` sync slice; a response allows once or persists a task/route preapproval, or denies with a message. Timeout (`llm_permission_timeout`), task deadline or cancellation removes the request and ends the wait with an explicit outcome; restart while awaiting permission marks the task interrupted and never replays prior tool calls. Permission decisions are audited with tool/decision/duration and no arguments.
- Harness tiers: `no_tools` (default), `workspace`, `host`. `workspace` passes the core workspace as cwd and maps to the harness's workspace-confined mode/flags; `host` passes the user's full harness permissions and requires the explicit `host` consent flag recorded per provider configuration/route. Network/browser access is separately granted.
- An adapter validates which tiers it can enforce for its detected harness version; an unsupported tier is not advertised and routing excludes it. `workspace` is a harness-enforced policy, not an OS sandbox; adapters must use the harness's real confinement flags and tests verify the mapped flags. `no_tools` is the only hard no-tool boundary; `host` is explicit user trust. OS isolation is a future change.
- Secret/environment isolation: provider secrets go only to the provider's adapter; MCP server secrets only to that server's env/headers; browser contexts get no user profile/cookies/secrets; harness env contains only launch/auth needs, workspace and selected tool grants. Daemon secrets, other providers' secrets and unrelated host env vars are never passed. The internal MCP token is per task, hashed at rest and never logged.

**Workspace manager:**

- Root is a daemon data directory subfolder `workspaces/` with mode 0700. Ephemeral workspaces are created per tool-enabled harness task and deleted after completion, failure, cancellation, timeout or shutdown; on startup stale ephemeral workspaces older than a small grace window are removed. Shared workspace ids are validated and scoped per caller (`shared/<callerId>/<workspaceId>`), bounded in count/TTL/size.
- Size/file-count checks run at task start, after tool events and at completion via a bounded directory scan; exceeding a quota stops the task with `workspace_limit`. A truncated scan reports a limit rather than blocking the daemon.
- Core web/MCP tools do not receive user project paths; browser tabs are bound to task/workspace context; MCP servers may be configured with their own directories (user-configured trust). Retried ephemeral harness tasks get fresh workspaces; shared workspaces keep existing files and tool calls from a failed attempt are never replayed.

### 5. Routing and settings

- Routing config: `defaultRoute` plus `purposes: Record<string, Route>` where `Route = { configId, model?, tools?: ToolPolicy, fallback?: Route[] }`. `ToolPolicy` includes `web?: boolean`, `browser?: boolean`, `browserEvaluate?: boolean`, `mcpServers?: string[]` (or per-tool allowlist), `coreTools?: string[] | boolean`, `pluginTools?: string[]`, `network?: boolean`, `harnessTier?: 'no_tools' | 'workspace' | 'host'`, `preapproved: ToolRef[]`, `unmatched: 'ask' | 'deny'`, `denyMessage?`. Purpose names are opaque caller labels; no learning-domain routes are hardcoded.
- Route validation checks the configuration exists and is enabled, model matches a known model when a catalog is present, tool sources exist/enabled/granted, tool groups enabled, browser group/host requirements and private-network consent, harness tier is advertised, permission policy refs are well-formed and fallback depth/count are bounded. At submission the gateway resolves the route, captures provider/config/model/effective tool policy/workspace/fallback chain, and persists the snapshot on the task; runtime changes affect only new tasks.
- Capability matching intersects task requirements (structured output, vision, tool calling, core MCP support, required tool sources/categories) with provider capabilities and route grants. If no provider supports tool calling (or harness MCP attachment where required) or the required sources are not granted/enabled, resolution fails `no_compatible_provider` (or `unauthorized` for missing caller grant) before queueing. A fallback re-runs matching and is attempted only for transient failures before any output delta or tool call.
- Settings commands (`setProviderConfig`, `setSecret`, `clearSecret`, `testProvider`, `refreshCatalog`, `setMcpServer`, `testMcpServer`, `refreshMcpCatalog`, `setRouting`, `setGrant`, `setToolGroup`, `setConsent`, `respondToPermission`, `cancelTask`, `getTask`) are daemon request handlers with structural schemas and authorization. They change daemon settings, not journal truth. Accepted changes update projections with new sync ids.
- Sync projections: collection resources `llm.providers` (non-secret config, status, catalog with stale marker, capabilities, permission/consent flags, secret presence), `llm.toolSources` (built-in web config non-secret, browser host status/catalog/capabilities, MCP server non-secret config/status/tool catalog, plugin/core tool catalog metadata, secret presence), `llm.toolGroups` (enabled flag and groups), `llm.permissions` (pending permission requests for the task/caller scope, bounded metadata and sanitized arguments) and `llm.routing` (routes/tool policies/grants). No secret field or full page content/tool result exists in any snapshot/delta schema; clients use the existing `SyncedStoreRegistry` with these descriptors.

### 6. Task model, persistence, queue and idempotency

Task record (fixed shape): `id`, `callerId`, `idempotencyKey`, `payloadHash`, `purpose`, `request` (messages, optional schema, required capabilities/tools, tool policy, optional workspace), `routeSnapshot` (provider/config/model/tool policy/workspace/fallback), `budget`, `deadlineAt`, `status`, `attempts`, `createdAt`, `startedAt`, `finishedAt`, `result`, `error`, `usage`, `toolCalls` summary, `permissionSummary`, `workspaceId`, `schemaVersion`.

- **TaskStore:** append-only JSONL WAL in the daemon data dir (`llm/tasks.log`), each record prefixed by schema version and carrying an event kind and checksum. Startup replays records into `Map<taskId, TaskRecord>` keeping the latest state; an incomplete trailing line is ignored as a crash tail; a malformed middle record is logged and quarantined (copy saved, store continues with earlier valid records) because the queue is derived operational state, not source of truth. Compaction writes a snapshot temp file, flushes, renames atomically and truncates the WAL on startup/retention threshold. Retention defaults: 10 000 completed tasks or 30 days, whichever is smaller, configurable and bounded; active tasks are never evicted.
- **Pending permission store:** bounded in-memory map plus persisted pending-request records for visibility; cleared on task end/cancel/restart. On restart a task that was `awaiting_permission` is treated like an interrupted attempt (fresh attempt/workspace or `llm_interrupted`), never resumed with a stale permission.
- **Idempotency:** key is `callerId + '\u0000' + idempotencyKey`; payload hash is SHA-256 of canonical JSON (sorted keys, bounded payload). Index `Map<key, { taskId, payloadHash }>` is rebuilt from retained records and pruned with retention. Same key + same hash returns existing task without provider call; same key + different hash fails `conflict`; callers never share keys.
- **Queue:** `TaskQueue` uses a bounded circular buffer (head index, no `Array.shift`) of ready task IDs with default cap 1 000; active runs are `Map<taskId, ActiveRun>` bounded by concurrency (default 4, configurable cap). Retry timers are `Map<taskId, Timer>` bounded by queue+active; a serialized `pump()` schedules queued tasks up to concurrency. New submissions beyond queue cap fail `queue_full`; resource caps and grants are checked before enqueue and again at launch. `awaiting_permission` tasks keep their active attempt/resources (bounded by deadline) and remain counted against concurrency so a paused harness process cannot be multiplied without bound.
- **State machine:** `queued → running → awaiting_permission → running → succeeded | failed | cancelled`, plus `queued → cancelled`, `awaiting_permission → failed | cancelled` and restart recovery; guarded transition functions on a tagged record; invalid transitions throw programmer errors. Not class-per-state.
- **Restart recovery:** load records; `queued` stays queued subject to deadline/queue cap; `running` and `awaiting_permission` are treated as interrupted attempts: if deadline remains, attempts remain and error is retryable, requeue with fresh attempt/workspace (shared workspace keeps files); otherwise fail `llm_interrupted`. No tool replay.
- **Authorization:** only callers with `llm.generate` may submit; tasks requesting tools need `llm.tools`; queries/cancellations only for owning caller (or explicit admin seam); invalid ownership returns `not_found`/`unauthorized` without leaking other tasks. Permission responses are authorized to the task owner/client scope.
- **Deadline:** task wall-clock runs from acceptance through queue wait, attempts, tool loop and permission waits; queued tasks past deadline fail `llm_timeout` when scheduled. Attempt count bounds provider calls; schema repair calls are bounded and count against budget/attempts. Permission waits use the remaining deadline and a separate bounded timeout.

### 7. Execution pipeline, budgets and cost

- **Submit:** validate request (bounded message count/bytes, schema depth/size, idempotency key length, tool policy/tool list bounds), authorize caller, dedupe, check queue cap and period cap, persist, enqueue.
- **Resolve/launch:** route/capability/permission matching; budget check (cost budget requires known pricing/reporting); workspace allocate for harness tasks; build allowed tool registry (built-in web/browser tools + granted core/plugin/MCP tools + harness bridge/MCP endpoint if applicable); create task MCP token/server for harnesses; create provider client; start deadline/cancel `AbortController`; bounded event buffer.
- **Attempt:** adapter yields final result/error and events; gateway runs model tool loop for tool-calling model APIs; counts tool calls against cap; aggregates usage; tracks `outputEmitted` (any output delta or tool call) for fallback policy; validates structured output; handles retry/fallback. Harness adapters emit permission requests that pause the task and resume via the same permission handler.
- **Model tool loop details:** each tool call validated against grant, schema and policy; permission preapproval/ask/deny handled before execution; executed via tool runtime with per-tool timeout and result cap; browser commands routed through the broker; task deadline and remaining budget bound each call; if deadline passes or cap reached, abort active tool/browser command and fail task (`llm_tool_limit`/`llm_timeout`). Returned `isError` results let the model recover within the remaining loop; errors do not retry automatically unless the model chooses to call again as a new call. Permission waits do not consume tool-call count until the call is allowed and executed.
- **Retry:** only transient provider codes (`llm_rate_limited`, attempt-level `llm_timeout` with deadline remaining, `llm_unavailable`, transport/5xx, `llm_interrupted` on restart) with bounded exponential backoff (default 1 s initial, multiplier 2, cap 30 s, max 3 attempts, total deadline bounds). Backoff uses injected scheduler/clock and jitter source; cancel clears timers. Non-transient codes fail immediately. Retry increments attempt and uses fresh ephemeral workspace; fallback only before output/tool call, revalidates route/permissions/sources.
- **Budgets:** request has `maxWallMs` (bounded), `maxInputTokens?`, `maxOutputTokens?`, `maxCostUsd?`. Wall time via timer + abort + process kill; output token cap passed to provider where supported, otherwise adapter rejects a task requiring it (`no_compatible_provider`/`unsupported`); input token cap estimated/validated before call; provider overrun or reported usage beyond cap fails `llm_budget_exhausted`; partial output never returned as success on cap failure. Tool time and permission waits count against task wall time.
- **Period spending cap:** config holds period (`daily`, local calendar day by injected clock) and cap in USD. Pricing per model from catalog/config (`pricePerInputToken`, `pricePerOutputToken` USD, optional); adapters reporting final cost use it. Cost is `known` when reported or computed, otherwise `unknown`. A task with `maxCostUsd` routes only to configurations with known cost reporting/pricing. Period spend is the sum of known cost for retained tasks in the period; unknown-cost calls are counted separately and never as 0. Before scheduling an attempt, known spend >= cap fails new tasks/attempts with `llm_budget_exhausted`; crossing during a call stops queued tasks and aborts active calls where supported (bounded overshoot by active attempts). Reset on period boundary. Task records expose aggregate usage/cost; unknown values are explicit.
- **Structured output:** response schema is a bounded JSON Schema subset (objects, arrays, strings, numbers, booleans, null, enum, required, additionalProperties, size/depth limits). Daemon validates with a pinned JSON Schema validator (Ajv, established by orchestrator) and never trusts provider claims. Providers asked for schema output only when advertised (OpenAI response format, Anthropic tool/JSON output, Ollama format where supported, harness schema flag if supported); otherwise bounded JSON instruction + validation. Up to 2 repair attempts append bounded validation errors within remaining budget/deadline; exhausted repair fails `llm_invalid_output`.
- **Cost accounting:** every attempt records provider/config/model, usage if reported, cost if known else unknown, duration, attempt number, outcome. Logs include structured fields but never prompts, messages, results, tool arguments/results, page content or secrets. Redaction scans provider/MCP/browser error strings for configured secret values before logging.

### 8. Error handling and retry (`error-handling`)

Error envelope uses the sync envelope shape (`code`, `message`, `retryable`, `domainCode?`, `details?`) with a gateway code union:

- Validation/authorization/policy: `invalid_request`, `unauthorized`, `conflict`, `not_found`, `queue_full`, `unsupported`, `provider_not_configured`, `provider_config_invalid`, `no_compatible_provider`, `workspace_limit`.
- Provider/task outcomes: `llm_auth_failed`, `llm_rate_limited`, `llm_unavailable`, `llm_timeout`, `llm_budget_exhausted`, `llm_invalid_output`, `llm_cancelled`, `llm_tool_limit`, `llm_permission_timeout`, `llm_interrupted`, `provider_protocol_error`, `internal`.
- Browser errors (returned to tool loop or request boundary): `browser_no_host`, `browser_host_unavailable`, `browser_host_ambiguous`, `browser_tab_not_found`, `browser_tab_limit`, `browser_unsupported_command`, `browser_navigation_rejected`, `browser_timeout`, `too_large`, `browser_limit`.
- Tool result errors (inside model loop): `invalid_request`, `unauthorized`, `permission_denied`, `not_found`, `too_large`, `unsupported`, `tool_unavailable`, `tool_timeout`, `browser_*`, `internal`; they are returned as bounded `isError` results with stable codes and do not leak paths/secrets.

Programmer bugs (invalid state transition, missing registration, violated invariant) throw plain `Error`; daemon request/task boundaries log with context and return generic `internal`. Operational failures (network, auth, invalid settings, timeout, process exit, malformed harness stream, MCP crash, browser host failure) map to stable envelopes with `retryable` set. Never swallow: cleanup, store write, kill, MCP close, browser cleanup and log errors are reported through the injected reporter; process-level handlers belong to the daemon entry point, not library code. Idempotency is enforced by caller+key and payload hash; retries reuse the same task id and never rerun completed work. Graceful shutdown stops accepting, clears retry timers, aborts active tasks, kills harness process trees, closes MCP servers and browser contexts/tabs, clears pending permission requests and releases internal MCP tokens.

### 9. Data structures and bounds (`js-data-structures`, `data-structures`)

| Concern                    | Structure                                                   | Bound / rule                                                                                                                            |
| -------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Provider types             | `Map<type, registration>`                                   | Built-ins + registered cap (default 128); duplicate conflict.                                                                           |
| Provider configs/secrets   | `Map<configId, config>` / `Map<configId, secret>`           | Config count bounded (default 256); secrets never serialized to sync.                                                                   |
| Tool contributors/catalog  | `Map<groupId, Map<name, ToolDefinition>>` + safe-name `Map` | Registration cap (default 256); task toolkit cap (default 64); duplicate conflict; cleared at task end.                                 |
| Internal MCP tokens        | `Map<hash, taskId>` + per-task token entry                  | One per active task; 256-bit random; revoked on end; timing-safe compare; never logged.                                                 |
| MCP servers/processes      | `Map<serverId, McpServerState>` + bounded process pool      | Default 8 concurrent server processes; tool catalog cap 256 tools/server; lazy start.                                                   |
| Browser hosts              | `Map<hostId, BrowserHostState>`                             | Default cap 16; host ID HMAC; unregister cleans tabs/pending.                                                                           |
| Browser tabs               | `Map<browserId, TabState>` per host/workspace               | Default 8 tabs/workspace; affinity; closed on task end/host disconnect.                                                                 |
| Browser pending commands   | `Map<requestId, PendingBrowserCommand>`                     | Default 32 pending globally, per-task cap 8; default timeout 15 s; no unbounded wait.                                                   |
| Permission requests        | `Map<requestId, PendingPermission>`                         | Default cap 256 global, 4 per task; default task concurrent 1; deadline/permission timeout; cleared on end/restart.                     |
| Task records / idempotency | `Map<taskId, record>` + `Map<key, {taskId, hash}>`          | Retention cap 10 000 completed / 30 days; active never evicted; prune index with records.                                               |
| Ready queue                | `CircularBuffer` / ring queue of task IDs                   | Default cap 1 000; O(1) push/consume; never `Array.shift`.                                                                              |
| Active runs / retry timers | `Map<taskId, ActiveRun>` / `Map<taskId, Timer>`             | Concurrency default 4 (bounded); timers tied to active/queued tasks only.                                                               |
| Tool event buffer          | Bounded ring/FIFO by count and bytes                        | Per task default 256 events / 64 KiB metadata; overflow truncates with marker or fails task; args/results dropped.                      |
| Tool result cap            | Bounded string/byte buffer                                  | Default 32 KiB per call; screenshot/image cap 2 MiB; snapshot/log/eval caps explicit; truncation marker; adapters cap before buffering. |
| Workspace handles          | `Map<workspaceId, Workspace>`                               | Ephemeral count bounded by concurrency; shared workspaces bounded count/TTL/size; stale cleanup.                                        |
| Catalog cache              | Map-based LRU per config/server                             | Default 32 entries / TTL 5 min; stale marker on refresh failure.                                                                        |
| Period cost aggregates     | Fixed-shape objects per period                              | Bounded retained periods; computed from retained task records where possible.                                                           |
| Wire DTOs                  | Plain objects/arrays                                        | Convert Map/Set at boundaries; no Map on the wire; fixed shapes.                                                                        |

No Singleton: registry, stores, scheduler, clock, fetch, DNS, process ports, browser hosts and MCP transports are injected from the daemon composition root. No unbounded Map/Set/timer/queue; tests assert caps.

### 10. Patterns and refactoring (`refactoring-guru-techniques`)

- **Smells to avoid (from Paseo reference and expected growth):** Large Class in one universal provider or tool adapter; Primitive Obsession in provider/task ids, modes, tool names, browser IDs and errors; Switch Statements on provider kind or tool source in the gateway; Long Parameter List/Data Clumps in launch, tool and budget data; Feature Envy where gateway builds harness flags, MCP payloads or browser commands; Duplicate Code in HTTP error/retry mapping. Split adapters by family, use named types/discriminated unions, pass request/route/limits objects and keep kind-specific logic inside adapters/tool sources.
- **Adapter** — provider families, browser hosts (local/client), tool sources (web, browser, MCP, plugin/core, harness bridge) and harness event parsers map heterogeneous protocols to canonical gateway types. Force: independent wire formats and process models; gateway stays kind-agnostic.
- **Strategy** — routing/capability matching, tool selection/grant/permission policy, host selection, retry/backoff, schema repair and redaction policies are small injected functions/interfaces with defaults. Force: tests need deterministic clocks/schedulers/policies; avoid class hierarchies per policy.
- **Factory** — adapter creation from provider type registration, tool source construction and per-task MCP server construction; forces construction isolation and test injection.
- **Observer** — task event stream, permission requests and sync projections; forces progress/status/permission delivery without polling; bounded buffers and no global event bus.
- **Facade** — daemon gateway exposes submit/cancel/query/settings/permission response over registry, queue, stores, MCP manager, browser broker and workspaces.
- **State** — task lifecycle uses a tagged status and guarded transitions, not a class per state; no State pattern unless behavior becomes state-specific.
- **No Singleton, no pattern spray.**

### 11. Toolchain, package layout and dependencies

- Existing strict TypeScript, pnpm setup, Vitest, Zod and ESLint/Prettier remain; no parallel conventions.
- Protocol: `packages/protocol/src/llm/{descriptor,errors,resources,schemas,index}.ts` — zero-Zod descriptor/error module, structural Zod schemas, sync resource descriptors, stable error codes; `packages/protocol/src/browser/{descriptor,schemas,index}.ts` — browser command/result/host capability schemas and errors. Exports `./llm`, `./llm/descriptor`, `./browser`.
- Daemon: `packages/daemon/src/llm/{registry,config,secrets,routing,grants,tools,web-tools,mcp,workspace,task-store,task-queue,gateway,retry,usage,structured-output,errors,events,sync-projection,permissions,mcp-server,token-registry,plugin-tools}.ts`; `packages/daemon/src/browser/{broker,local-host,types}.ts`; `providers/{openai-compatible,anthropic,ollama,harness-process,claude-code,codex,omp,pi,acp}.ts`; optional `mcp-bridge.ts`; platform process-kill behavior files if needed. Export `./llm` and `./browser` from daemon index.
- Client: use existing sync registry with llm/browser resource descriptors; add `packages/client/src/llm/` typed resource helpers and permission-response commands, and a typed `browser_host` registration seam if needed. No provider clients, no web/MCP/browser execution in the client in this change; concrete browser host transport arrives with the transport change. No UI.
- New runtime dependencies (established once by orchestrator): pinned JSON Schema validator (Ajv 8.x); pinned official MCP TypeScript SDK (client and server) for stdio/HTTP MCP clients and the internal MCP endpoint; pinned HTML parser/text extractor for `web_read`; pinned browser automation dependency (Playwright with Chromium installed in development/packaging, runtime never downloads) for the local browser host; no HTTP client (global `fetch`), no CLI SDK (process spawn). Process tree kill uses Node built-ins/platform commands. Data dir resolution uses Node path/fs with injectable root; tests use temp dirs.
- Formatting/lint: existing rules apply. Files adapted from Paseo (`browser-tools/broker.ts`/`tools.ts`, `agent/mcp-server.ts`, `mcp-token-registry.ts`, `runtime-mcp-config.ts`, `tool-policy.ts`, `tool-metadata.ts`, `parseMcpToolName`) must carry Apache-2.0 attribution and modification notices; no Paseo brand assets or agent-session code.

### 12. Test strategy

- Protocol: structural schema tests for provider configs, non-secret snapshots, routing, tool policy/permission requests, MCP server config, web config, browser commands/results/host capabilities, task requests/results, tool definitions/results, error envelopes, workspace types, unknown/malformed variants; static check that descriptor/errors have no Zod runtime import.
- Provider registry/config: validation fields, duplicate type `conflict`, multiple configs per type, enable/disable, secret presence only, config atomic save/reload.
- Adapters: fake `fetch` for Ollama/OpenAI-compatible/Anthropic covering catalog, structured request, tool definitions/tool calls/tool results, usage, error/status mapping, abort; fake process port (and one real fixture process where supported) for Claude Code/Codex/OMP/Pi covering JSONL parsing, permission flags, permission requests/responses, MCP endpoint attachment, tool events, tool/browser grants, process-tree kill, malformed stream, missing executable/auth status; ACP fake peer for handshake/prompt/permission handling/MCP config.
- Tools: fake search backend and fetch/DNS ports for `web_search`/`web_read` (public URL, private/loopback/link-local/metadata rejection, redirect revalidation, byte/time caps, script stripping, no auth forwarding); fake MCP peer for initialize/list/call, tool-name mapping, invalid args, result cap, crash/restart, timeout, cleanup; internal MCP endpoint tests for token auth (unknown/foreign/revoked), per-task catalog filtering, headers not argv, malformed MCP requests, task-end cleanup; plugin/core tool registration conflict/grant/execution; harness bridge scoping/token isolation; tool group/provider policy filtering; grant revocation cancellation.
- Browser: fake browser host tests for broker registration ambiguity/explicit host/affinity/unknown tab/host disconnect/unsupported command/limits/pending timeout; fake browser engine tests for local host contexts, workspace tab scoping, dedicated profile, navigation scheme/private-address/redirect rejection, upload workspace restriction, evaluate grant, screenshot/result caps, cleanup on task end/shutdown; one feature-gated real-browser smoke test; client-host registration seam test in-process.
- Permissions: policy preapproval refs (plain/MCP), unmatched ask/deny, deny non-blank message, interactive allow/deny/resolution, timeout/deadline/cancel, revocation cancellation, pending request bounds, sync visibility/response across two clients, restart interrupted awaiting_permission, harness permission event mapping, preapproved native passing, logs omit arguments/results.
- Tool loop: model returns tool call → tool executed → result returned → final answer; unknown tool/unauthorized/invalid args; permission pause/deny; error result recovery; max tool calls `llm_tool_limit`; oversized result truncated; deadline cancels tool/browser command; no tools offered when ungranted; model without tool calling excluded.
- Gateway: queue/concurrency/queue-full/cancel, durable restart recovery (queued, interrupted, awaiting_permission, completed), idempotency (in-flight, completed, conflicting payload, different callers), budgets/deadlines/period cap, retry/backoff/transient classification, structured output valid/invalid/repair/exhausted, routing/capability/permission matching, fallback before/after output or tool call, harness workspace creation/cleanup/shared/quota, no secret/prompt/tool-arg/page-content logging.
- Sync: provider/tool-source/browser-host/tool-group/permission/routing projections with versioned ids, live updates between two clients, secret presence without value, provider/MCP/browser failure does not break other slices.
- Edge cases explicitly named in the specs are each covered by a test or fixture; no tautological tests.

### 13. Risks / Trade-offs

- **Web and MCP content is untrusted input (prompt injection).** A model may be steered by page/tool content to call other granted tools. → Tools are disabled by default, grants are per source/category, `llm.tools` is required, tool results are labeled untrusted data, no secrets reach the model, high-risk tools (`browser_evaluate`, `browser_upload`, `host`) need explicit grants, and no tool can be invoked that is not in the granted task toolkit.
- **Browser automation is high-risk.** A browser can reach internal services, execute page scripts, upload workspace files or display sensitive content. → Dedicated profile with no user cookies/secrets, disabled downloads by default, workspace-only uploads, elevated `browser_evaluate` grant, http/https only, private-address blocking with consent and redirect revalidation, bounded tabs/bytes/time, no page content in logs; workspace confinement is app policy, not OS sandbox.
- **Local browser dependency is heavy.** Playwright/Chromium increases install/package size and may be missing on some systems. → Pin dependency, report `not_installed`/`browser_host_unavailable`, never download at runtime, keep browser tools opt-in, and support connected client hosts through the same broker.
- **Permission prompts can stall tasks.** A task waiting for `ask` holds a concurrency slot and resources. → Permission waits are bounded by permission timeout and task deadline, unattended defaults to `deny`, pending requests/task caps are bounded, cancellation cleans up, and interactive routes opt into `ask` explicitly.
- **Internal MCP token leakage.** A token could expose task tools if placed in argv or logs. → 256-bit random, stored hashed, timing-safe compare, passed via headers/env where supported, never logged/persisted, revoked at task end, catalog is task-scoped.
- **Harness tools are host-privileged.** `workspace` tier relies on each harness enforcing its own flags; a shell can still escape if the harness does not confine it. → Adapters probe and map real confinement flags, only advertise enforceable tiers, keep `no_tools` default, require explicit consent for `host`/network, document the limit; OS sandboxing is a future change. Never claim workspace is a security sandbox.
- **MCP servers are user-configured trusted programs/remote services.** → Explicit per-server grant, daemon-only secrets, cleaned env, no shell interpolation, bounded processes/timeouts/results, status and error containment; treat like plugins in trust model.
- **SSRF through web and browser tools.** → Scheme allowlists, DNS resolution checks on every hop, private/loopback/link-local/metadata blocking by default, redirect/byte/time caps, opt-in `allowPrivateNetwork` only with explicit consent.
- **Harness CLI formats drift.** → Version/status probe, feature-gated capabilities, fixture tests, `provider_protocol_error` with bounded diagnostics, no silent tier downgrade.
- **Secrets at rest are plaintext in a daemon file.** → Separate 0600 file, atomic write, strict redaction, injectable `SecretStore`; OS keychain is a future adapter. Document risk.
- **Spending cap cannot bound unknown-cost providers.** → Cost budgets require known cost reporting/pricing; unknown cost marked and counted separately; cap limits known spend, bounded overshoot by in-flight calls documented.
- **Workspace quotas are scanned, not filesystem-quota enforced.** → Bounded scans after tool events/completion/end; task stopped on exceed; disk usage limits in future.
- **Task WAL corruption or crash mid-write.** → Trailing partial record ignored; corrupt region quarantined with earlier records recovered; tasks are derived operational state and can fail `llm_interrupted`; idempotency keys dedupe client retries while retained.
- **Provider/tool breadth grows tasks.** → Shared contracts/fixtures; family adapters; long tail via provider registration seam, MCP tool sources and plugin tool seam.
- **No plugin host yet.** → Authorization, registration, tool and browser-host seams are testable in-process with injected grants/providers/tools; default denied; UI/consent arrives with plugin host.

### 14. Migration Plan

- Additive package modules/exports, daemon config directory files and WS/HTTP config; no existing data migration.
- Existing sync foundation is unchanged; new sync resources are additive. Feature starts with zero providers, no routes, no MCP servers, no browser hosts/tabs and all grants/groups denied/disabled, so behavior without LLM or tools is unchanged.
- Rollback: remove new modules/exports; config/workspace/browser-profile dirs can be deleted; tasks/config/MCP/permission records are daemon-local operational state, not journal truth.

### 15. Open Questions

- Which exact CLI versions and flag sets for Claude Code, Codex, Oh My Pi and Pi are supported at implementation time; adapters probe and feature-gate rather than assume.
- Whether `@modelcontextprotocol/sdk` (client and server) or a minimal protocol implementation is the better pinned dependency for stdio/HTTP MCP transports and the internal endpoint; decided at implementation with the same observable contract.
- Packaging of the local browser binary (Playwright Chromium bundled vs configured system Chrome/Chromium) and whether connected client browser-host transport lands with the daemon transport or UI milestone.
- Whether Paseo-style permission suggestions/`updatedPermissions` (update input, always allow specific action) are needed in v1 or whether allow-once/deny plus explicit route preapproval is sufficient; the response schema leaves room for extension.
- Whether OS-keychain secret storage and OS sandboxing for harness, browser and MCP processes are the next hardening changes.
- Whether task progress/token streaming and tool-call progress events should be exposed to clients in the plugin/UI change; this change stores final results and bounded status/permission requests only.
