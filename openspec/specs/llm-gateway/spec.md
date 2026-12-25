# llm-gateway Specification

## Purpose

Provide a single daemon-owned gateway so the user can configure model APIs, local inference and agent harnesses, and let models call granted web, core/plugin, MCP and harness tools through a per-task internal MCP endpoint and permission flow while running bounded, cost-controlled tasks with structured results and synced settings.

## Requirements

### Requirement: Configurable providers

The system SHALL let the user add, edit, enable, disable and remove provider configurations for model APIs (OpenAI-compatible HTTP endpoints, Anthropic API, Ollama) and headless CLI or ACP harnesses (Claude Code, Codex, Oh My Pi, Pi, generic ACP). Each configuration carries non-secret settings, write-only secret settings and a declared capability set, and MUST be validated before it can serve tasks.

#### Scenario: Configure a local model endpoint

- **WHEN** the user saves a valid Ollama endpoint configuration and enables it
- **THEN** the configuration appears as an enabled provider with a model catalog and without requiring a secret

#### Scenario: Configure a headless harness

- **WHEN** the user saves a valid command and settings for a supported harness and enables it
- **THEN** the harness appears in the provider list and can receive tasks

#### Scenario: Reject invalid provider settings

- **WHEN** the user saves a configuration with a missing required field or a malformed endpoint or command
- **THEN** the save is rejected with a field-specific error and any previous valid configuration remains unchanged

### Requirement: Secret isolation

Provider and MCP server secrets MUST be stored only inside the daemon and MUST NOT appear in client sync snapshots, task results, errors, audit records or logs. Clients and callers SHALL observe only whether a secret is set, never its value.

#### Scenario: Secret value never leaves the daemon

- **WHEN** the user stores an API key for a provider or an MCP server and a client reads settings through sync
- **THEN** the snapshot reports that the secret is set and contains no secret value

#### Scenario: Secrets are redacted from failures and logs

- **WHEN** a provider or MCP call fails and the gateway logs the outcome or returns an error to a caller
- **THEN** the secret, authorization header and raw response body are absent from the error, log and task record

### Requirement: Provider status and catalog

The system SHALL report each configured provider's status (`ready`, `unauthenticated`, `not_installed`, `unreachable`, `disabled`), a bounded diagnostic and its available models, options, permission modes and tool-calling capabilities. Status and catalog refresh SHALL run only on explicit user action or bounded background refresh and MUST NOT install, update or start interactive sign-in flows.

#### Scenario: Missing harness executable

- **WHEN** the configured harness command cannot be found on explicit status check
- **THEN** the provider reports `not_installed` with a bounded diagnostic and no installation is attempted

#### Scenario: Missing credentials or unreachable service

- **WHEN** a provider requires credentials that are not set or its local endpoint cannot be reached
- **THEN** the provider reports `unauthenticated` or `unreachable` respectively

#### Scenario: Catalog refresh failure preserves last known catalog

- **WHEN** a catalog refresh fails after a previous successful discovery
- **THEN** the provider reports the refresh failure and keeps the last known catalog marked stale rather than showing an empty catalog

### Requirement: Provider capabilities and matching

Every provider configuration MUST declare which task capabilities it supports, such as structured output, streaming, vision, model tool calling, harness tool use, core/internal MCP tool use, web access and usage or cost reporting. A task declares its required capabilities, and the gateway SHALL route it only to an enabled provider and model that satisfy all requirements; when none matches it MUST fail with `no_compatible_provider` without contacting a provider.

#### Scenario: Route to a capable provider

- **WHEN** a task requires structured output and vision and exactly one enabled configuration declares both
- **THEN** the gateway routes the task to that configuration

#### Scenario: Tool-requiring task matches a capable provider

- **WHEN** a task requires web or model tool calling and an enabled provider supports tool calling (or harness tool use) with the required granted tool sources
- **THEN** the gateway routes the task to that provider

#### Scenario: No compatible provider

- **WHEN** a task requires tool calling and no enabled provider and model supports tool calling with the required granted tools
- **THEN** the task fails with `no_compatible_provider` and no provider is called

### Requirement: Routing by purpose

The user SHALL configure a default provider and model and optional per-purpose provider and model overrides, tool policies and fallback chains. Routing changes MUST be validated when saved and affect new tasks only; a running task keeps the provider, model, tools and permissions chosen at start. A fallback SHALL be attempted only when the primary fails before producing output or a tool call and a fallback is configured.

#### Scenario: Per-purpose override

- **WHEN** the default route is provider A and the configured `grading` purpose route is provider B
- **THEN** a `grading` task uses provider B

#### Scenario: Fallback before output or tool use

- **WHEN** the primary provider fails transiently before producing output or making a tool call and a fallback is configured
- **THEN** the task attempts the fallback and records both attempts

#### Scenario: No fallback after partial output

- **WHEN** the primary provider has already streamed output or issued a tool call before failing
- **THEN** the gateway does not call a fallback and reports the failure for the task

#### Scenario: No configured provider

- **WHEN** no enabled provider is configured and a task is submitted
- **THEN** the task fails with `provider_not_configured`

### Requirement: Authorized task submission

Only callers granted `llm.generate` by the user MAY submit tasks; submissions without that grant MUST fail with `unauthorized`. A task requesting tools MUST also have an `llm.tools` grant. A submission declares purpose, inputs, optional schema, required capabilities, required tools, optional tool policy (`preapproved` tool references and `unmatched: ask | deny`), optional workspace, budget, deadline and idempotency key; malformed submissions MUST be rejected before queueing.

#### Scenario: Granted caller submits a task

- **WHEN** a caller with an active `llm.generate` grant submits a valid task with a budget and deadline
- **THEN** the gateway accepts it and returns a task identifier and queued status

#### Scenario: Ungranted caller is refused

- **WHEN** a caller without an active `llm.generate` grant submits a task
- **THEN** the submission is refused with `unauthorized` and nothing is queued

#### Scenario: Tool task without tool grant is refused

- **WHEN** a caller with `llm.generate` but without `llm.tools` submits a task requiring web or MCP tools
- **THEN** the submission is refused with `unauthorized` before routing or queueing

#### Scenario: Malformed submission

- **WHEN** a submission has a missing input, a non-positive deadline or an invalid budget
- **THEN** it is rejected with `invalid_request` before any provider is contacted

### Requirement: Durable task lifecycle

Accepted tasks SHALL move through `queued`, `running`, `awaiting_permission`, `succeeded`, `failed` and `cancelled` states, and records MUST persist across restarts. On restart, unfinished tasks MUST resume or fail explicitly; an `awaiting_permission` task MUST never replay prior tool calls. Completed results SHALL remain retrievable within retention bounds.

#### Scenario: Queued task survives restart

- **WHEN** the daemon restarts while a task is queued
- **THEN** the task remains known and is scheduled after startup without resubmission

#### Scenario: Interrupted running task is recovered explicitly

- **WHEN** the daemon restarts while a task is running and the task has retry attempts remaining
- **THEN** the task is retried in a fresh ephemeral workspace or fails with an explicit interrupted error when attempts are exhausted

#### Scenario: Completed task retention is bounded

- **WHEN** the number of completed tasks exceeds the configured retention cap
- **THEN** the oldest completed records are evicted while active tasks remain intact

### Requirement: Idempotent submission

Repeated submissions with the same caller scope, idempotency key and identical payload MUST return the same task and outcome without invoking a provider twice. Reusing the same key with a different payload MUST fail with `conflict`. Different callers MAY use the same idempotency key independently.

#### Scenario: Duplicate submission while running

- **WHEN** the same caller submits an identical task with the same idempotency key while the first task is still running
- **THEN** the gateway returns the existing task identifier and does not start a second provider call

#### Scenario: Idempotency key conflict

- **WHEN** the same caller reuses an idempotency key with a different payload
- **THEN** the submission fails with `conflict`

#### Scenario: Same key from different callers

- **WHEN** two different callers submit tasks with the same idempotency key
- **THEN** the gateway treats them as independent submissions

### Requirement: Task budgets and timeouts

Every task MUST carry a wall-clock deadline and token or cost limits. The gateway MUST enforce those limits with bounded concurrency and support cancellation. Exceeding a limit or cancelling MUST terminate the provider call, active tool executions, MCP calls and harness process trees, and report `llm_timeout`, `llm_budget_exhausted` or `llm_cancelled`; output MUST NOT be silently truncated as success. A task requesting a cost budget MUST route only to a provider that reports or prices cost.

#### Scenario: Deadline terminates a harness and its tools

- **WHEN** a running harness provider exceeds the task deadline
- **THEN** the gateway terminates the harness process tree and its child tools and reports `llm_timeout`

#### Scenario: Deadline cancels an in-flight tool

- **WHEN** a model-API task exceeds its deadline during a web or MCP tool call
- **THEN** the gateway cancels the tool call and reports `llm_timeout`

#### Scenario: Budget exhaustion is explicit

- **WHEN** a provider call or tool loop would exceed the task token or cost limit
- **THEN** the task stops and fails with `llm_budget_exhausted` rather than returning truncated output as success

#### Scenario: Cancellation

- **WHEN** an authorized caller cancels a queued or running task
- **THEN** the task becomes `cancelled` and a running provider, tool or harness invocation is terminated

#### Scenario: Cost budget requires cost reporting

- **WHEN** a task declares a cost budget and the only compatible provider does not report or price cost
- **THEN** the task is rejected with `no_compatible_provider` rather than running without a cost bound

### Requirement: Spending cap

The user SHALL configure a spending cap over a period. When recorded cost reaches the cap, the gateway MUST stop scheduling new provider calls and reject or fail queued tasks with `llm_budget_exhausted` until the period resets or the cap is raised. Calls whose provider reports no cost and have no configured pricing MUST be marked unknown and MUST NOT be counted as zero cost.

#### Scenario: Cap reached

- **WHEN** recorded spending for the current period reaches the configured cap and a new task arrives
- **THEN** the gateway refuses to schedule a provider call and the task fails with `llm_budget_exhausted`

#### Scenario: Cap reset

- **WHEN** the spending period rolls over or the user raises the cap
- **THEN** new tasks may be scheduled again

#### Scenario: Unknown cost is not zero

- **WHEN** a task completes on a provider that reports no cost and has no configured pricing
- **THEN** its cost is marked unknown in the task record and is not reported as zero spent cost

### Requirement: Bounded retry policy

The gateway MUST retry only transient failures (rate limits, timeouts, network errors, provider server errors) with bounded exponential backoff and bounded attempts within the task deadline. Authentication failures, invalid requests, schema failures and policy refusals MUST NOT be retried automatically. A retry in an ephemeral workspace starts fresh and MUST NOT replay tool calls from the failed attempt; a shared workspace keeps existing files.

#### Scenario: Transient failure then success

- **WHEN** a provider returns a rate-limit response on the first attempt and succeeds on the next within the deadline and attempt cap
- **THEN** the task succeeds and records both attempts

#### Scenario: Non-transient failure stops immediately

- **WHEN** a provider rejects credentials or the request as invalid
- **THEN** the task fails after one attempt with the corresponding non-retryable error

#### Scenario: Attempt cap and backoff

- **WHEN** transient failures continue until the attempt cap or deadline is reached
- **THEN** retries stop at the bound and the task fails with the last transient error

#### Scenario: Tool calls are not replayed on retry

- **WHEN** a task fails after executing tool calls and is retried
- **THEN** the gateway does not replay the previous attempt's tool calls automatically

### Requirement: Structured output validation

When a task requests a response schema, a successful result MUST conform to that schema. The gateway MUST validate output independently of the provider and MAY perform bounded repair attempts within the remaining budget and deadline; if no valid output is produced, the task MUST fail with `llm_invalid_output` and invalid output MUST NOT be returned as success.

#### Scenario: Valid structured result

- **WHEN** a provider returns output matching the requested response schema
- **THEN** the task succeeds with the validated structured result

#### Scenario: Invalid output is repaired

- **WHEN** a provider returns output that fails schema validation and the task has remaining budget and an attempt available
- **THEN** the gateway requests a bounded repair and succeeds if the repaired output validates

#### Scenario: Repair exhausted

- **WHEN** output remains invalid after the allowed repair attempts or remaining budget
- **THEN** the task fails with `llm_invalid_output`

### Requirement: Model tool calling

The gateway SHALL expose granted tools to models supporting tool calling. Each model tool call MUST be validated, checked against grant and permission policy, executed through the tool runtime and answered with a bounded result before the loop continues. A call without a matching grant MUST NOT execute. Harness providers run their own tool loop, may reach the core catalog over MCP and surface native permission requests through the same flow.

#### Scenario: Model calls a built-in web tool

- **WHEN** a model-API task with web tools granted emits a web search or page reading tool call
- **THEN** the gateway executes the tool, returns a bounded result and continues the task loop

#### Scenario: Model calls an MCP tool

- **WHEN** a model-API task with a granted MCP server emits a tool call discovered from that server
- **THEN** the gateway calls the MCP server with the validated arguments and returns the bounded result

#### Scenario: Model calls a core or plugin tool

- **WHEN** a model-API task with a granted core or plugin tool emits a matching tool call
- **THEN** the gateway executes it through the tool runtime or plugin tool seam and returns the bounded result

#### Scenario: Tool call is not granted

- **WHEN** a model emits a tool call that is not allowed by the task or route grants
- **THEN** the gateway does not execute the tool and returns a structured permission error to the loop

#### Scenario: Tool call requires permission

- **WHEN** a model emits a tool call that is allowed by route grants but not preapproved and the route policy is `ask`
- **THEN** the gateway pauses the task in `awaiting_permission` until the user allows or denies the call, then continues or returns a denial result to the model

#### Scenario: Model does not support tool calling

- **WHEN** a provider or model cannot use tool calling and a task requires tools
- **THEN** that provider is not matched and the task fails with `no_compatible_provider` or routes to a capable one

### Requirement: Built-in web tools

The gateway SHALL provide built-in web search and page reading tools for authorized tools tasks. Search MUST use a user-configured search backend; page reading MUST fetch and extract bounded text over HTTP without executing page scripts. Both tools MUST require a web/network grant, enforce time and byte limits, and reject loopback, private and link-local destinations unless explicitly allowed.

#### Scenario: Web search returns results

- **WHEN** a model calls web search with a query and a search backend is configured and granted
- **THEN** the gateway returns a bounded list of results with titles, URLs and snippets

#### Scenario: Page reading extracts text

- **WHEN** a model calls page reading for an allowed public URL
- **THEN** the gateway returns bounded extracted page text and metadata

#### Scenario: Internal destination blocked

- **WHEN** a model requests page reading or search against a loopback, private or link-local address without explicit permission
- **THEN** the call is rejected with a structured error and no internal request is made

#### Scenario: Web tool timeout or oversized page

- **WHEN** a web tool call exceeds its time limit or the page exceeds the byte limit
- **THEN** the call fails or returns bounded truncated content with the limit recorded

### Requirement: MCP tool sources

The user SHALL be able to configure, enable, disable and remove MCP servers over stdio or HTTP with daemon-stored secrets. The gateway MUST discover each server's tools, expose non-secret configuration, status and tool catalog to settings, and call granted tools with bounded time and result size. It MUST NOT install MCP servers automatically, MUST preserve the last known catalog when refresh fails, and MUST clean up spawned server processes on close or shutdown.

#### Scenario: Discover MCP tools

- **WHEN** the user saves a valid MCP server configuration and refreshes its catalog
- **THEN** the server reports ready status and its tools appear available for routing and grants

#### Scenario: Call a granted MCP tool

- **WHEN** an authorized model task calls a tool discovered from an enabled and granted MCP server
- **THEN** the gateway sends the call to the server within limits and returns a bounded result

#### Scenario: Disabled MCP server is not routable

- **WHEN** an MCP server is disabled or removed
- **THEN** its tools are not offered to models and tasks requiring only those tools fail with `no_compatible_provider`

#### Scenario: MCP server crash or timeout

- **WHEN** an MCP server process exits unexpectedly or a tool call times out
- **THEN** the call fails with a bounded structured error, the server status is updated and the daemon continues

### Requirement: Tool permissions and consent

Tools are disabled by default. Enabling tools requires an `llm.tools` caller grant, a daemon tool group, and explicit grants per tool source: web/network, MCP server/tool, core/plugin tools, and a harness tier (`no_tools`, `workspace`, `host`) with separate grants. `host` requires explicit consent; tasks MUST NOT exceed route policy and revocation cancels active tasks. Unenforceable tiers MUST NOT be advertised; provider policy can only narrow grants.

#### Scenario: Tools disabled by default

- **WHEN** a route has no tool grants and a task requests web tools
- **THEN** the task fails before any provider or tool is invoked

#### Scenario: Web grant required

- **WHEN** a task requires web tools and the route lacks a network or web grant
- **THEN** the task fails with `unauthorized` or `no_compatible_provider` and no network request occurs

#### Scenario: MCP server consent required

- **WHEN** a task requires a tool from an MCP server that is not granted for the route
- **THEN** the tool is not offered to the model and the task fails before routing or tool execution

#### Scenario: Plugin or core tool consent required

- **WHEN** a task requires a plugin or core tool that is not granted or whose group is disabled
- **THEN** the tool is not offered to the model or internal MCP endpoint and the task fails before routing or tool execution

#### Scenario: Host tier requires consent

- **WHEN** a user selects the `host` tier for a harness without granting host access
- **THEN** the configuration is rejected or the tier remains unavailable and host-tier tasks are refused

#### Scenario: Provider tool policy narrows

- **WHEN** a provider policy disables a tool name that a route otherwise grants
- **THEN** that tool is not offered to models or the harness through the provider

#### Scenario: Grant revocation cancels active tasks

- **WHEN** the user revokes a tool, MCP or host grant while a task using it is running
- **THEN** the gateway cancels the task and terminates its tool call, harness process tree or MCP call

### Requirement: Tool policy and permission prompts

The gateway SHALL support tool policy with `preapproved` references (plain tool or MCP `{server, tool}`) and `unmatched: "ask" | "deny"` plus an optional deny message. Non-preapproved calls MUST be denied with a non-blank message for `deny` or pause the task in `awaiting_permission` for `ask`. Pending requests SHALL be bounded, sync-visible and answered allow/deny; waits are bounded by permission timeout and task deadline; unattended tasks use `deny`.

#### Scenario: Preapproved tool executes

- **WHEN** a model or harness calls a tool matching the policy's `preapproved` list
- **THEN** the gateway executes it without creating a permission request

#### Scenario: Unmatched deny policy

- **WHEN** a task uses `unmatched: "deny"` and a non-preapproved tool is requested
- **THEN** the gateway denies it immediately with a non-blank message and no tool executes

#### Scenario: Interactive permission granted

- **WHEN** a task uses `unmatched: "ask"`, a non-preapproved tool is requested, and the user responds allow
- **THEN** the task leaves `awaiting_permission`, executes the tool once, and continues

#### Scenario: Interactive permission denied

- **WHEN** a task uses `unmatched: "ask"`, a non-preapproved tool is requested, and the user responds deny with a message
- **THEN** the task leaves `awaiting_permission`, the tool does not execute, and the denial message is returned to the model or harness

#### Scenario: Permission timeout or cancellation

- **WHEN** a pending permission request reaches its timeout or the task deadline, or the task/caller is cancelled
- **THEN** the request is removed, the task leaves `awaiting_permission` and ends with an explicit permission timeout, cancellation or denial outcome

#### Scenario: Permission request is private

- **WHEN** a pending permission request is published through sync or logged
- **THEN** it contains bounded tool/source metadata and sanitized arguments as needed for the decision, and no secrets or unbounded payloads; logs omit arguments and results

#### Scenario: Sync client sees pending permission

- **WHEN** one client holds a pending permission request and another client observes the permissions slice
- **THEN** the other client sees the pending request and can respond to it without polling

### Requirement: Core tool catalog and internal MCP endpoint

The daemon SHALL own a core tool catalog with metadata and safe wire names mapped back to their source. It SHALL serve the task's granted subset over an internal MCP endpoint scoped by a per-task bearer token, with unknown, expired or cross-task tokens rejected. Harness adapters SHALL attach the endpoint natively or bridge it; model providers use the same catalog in-process. Tool groups and provider/task policy MUST filter both paths consistently.

#### Scenario: Core tool endpoint is task scoped

- **WHEN** a task's harness lists tools over the internal MCP endpoint
- **THEN** it receives only tools granted to that task, with safe names and metadata, and no other task's tools

#### Scenario: Wrong or revoked token is rejected

- **WHEN** a request presents an unknown token, another task's token or a token whose task has ended
- **THEN** the endpoint rejects it with `unauthorized` and does not list or execute tools

#### Scenario: Model loop and MCP endpoint share catalog

- **WHEN** a tool is granted to a task and the same catalog is available through a model tool loop and the internal MCP endpoint
- **THEN** both paths resolve the same tool identity, metadata, argument schema and result bounds

#### Scenario: Tool group filtering

- **WHEN** the core, plugin or MCP tool group is disabled in daemon settings
- **THEN** those tools are absent from the catalog offered both to models and to harnesses over the internal MCP endpoint

#### Scenario: Tool endpoint failure does not break daemon

- **WHEN** a malformed MCP request arrives or a harness drops the connection
- **THEN** the endpoint returns a bounded structured error or closes that task's connection and the daemon and other tasks continue

### Requirement: Plugin and core tool registration seam

Core and plugin tools SHALL be registerable through one tool seam with metadata, bounded schemas, an execute handler bound to task context and duplicate-name `conflict`. Plugin tool execution MUST verify the caller/task grant; plugin tools MUST be exposed to models and harnesses like core tools. The plugin host is outside this change; the seam MUST be testable with an in-process registration.

#### Scenario: In-process plugin tool is exposed

- **WHEN** an in-process test plugin registers a tool and a task is granted it
- **THEN** the tool appears in the task's model toolkit and internal MCP tool list and executes through the plugin seam

#### Scenario: Duplicate tool name

- **WHEN** a plugin attempts to register a tool name that collides in its group
- **THEN** registration fails with `conflict` and the original tool remains usable

#### Scenario: Plugin tool not granted

- **WHEN** a task without a grant for a plugin tool calls it directly
- **THEN** execution is refused with `unauthorized` and the plugin handler is not invoked

### Requirement: Harness workspaces and native tools

The daemon SHALL provision a bounded core-owned workspace per tool-enabled harness task outside user projects and daemon data; ephemeral workspaces are destroyed after the task, shared ones are caller-scoped and stale ones removed at startup. Harness tools run with that workspace as cwd and a cleaned environment. Adapters SHALL attach or bridge the per-task MCP endpoint, pass preapprovals natively and route native permission requests through the permission flow.

#### Scenario: Fresh workspace per harness task

- **WHEN** two ephemeral tool-enabled harness tasks run one after another
- **THEN** the second starts with an empty workspace and cannot see the first task's files

#### Scenario: Workspace tier file access

- **WHEN** a harness runs in the `workspace` tier and a tool attempts to read or write outside the workspace
- **THEN** the harness permission mode denies the operation and the denial is reported as a tool error

#### Scenario: Shared workspace reuse

- **WHEN** a caller requests a shared workspace identifier for two related tasks within its scope
- **THEN** both tasks use the same core-owned workspace until retention expires

#### Scenario: Workspace quota or cleanup

- **WHEN** harness tools exceed the workspace size or file-count quota, or the task ends or the daemon shuts down
- **THEN** the task stops with `workspace_limit` if exceeded and the workspace is cleaned or retained according to policy

#### Scenario: Harness uses core tools over internal MCP

- **WHEN** a harness task is granted core or plugin tools and its adapter supports MCP server configuration
- **THEN** the adapter attaches the task-scoped internal MCP endpoint and the harness can call only granted tools through it

#### Scenario: Harness permission request flows through gateway

- **WHEN** a harness requests permission for a non-preapproved tool under an `ask` policy
- **THEN** the task enters `awaiting_permission`, the request is published through sync, and the adapter receives the user's allow or deny response

#### Scenario: Harness permission request under deny policy

- **WHEN** a harness requests permission for a non-preapproved tool under a `deny` policy or an unattended task
- **THEN** the adapter receives a non-blank deny response and the tool does not execute

### Requirement: Tool loop bounds and observability

The gateway MUST bound every tool loop by a maximum tool-call count, per-tool timeout, task deadline and task budget. Reaching the count limit MUST stop the task with `llm_tool_limit`; oversized tool results MUST be bounded before reaching the model; cancellation and deadline MUST terminate in-flight tools, harness process trees and MCP calls. Tool-call events MUST record source, tool name, category, duration and status, and MUST NOT log arguments or results by default.

#### Scenario: Tool call limit reached

- **WHEN** a model loop or harness exceeds the task's maximum tool calls
- **THEN** the gateway terminates active tools or the harness process tree and fails the task with `llm_tool_limit`

#### Scenario: Oversized tool result

- **WHEN** a web, MCP, core/plugin or harness tool returns more bytes than the configured result cap
- **THEN** the result is truncated or rejected with an explicit bounded marker before reaching the model

#### Scenario: Tool events are bounded and private

- **WHEN** tool calls carry large arguments or results
- **THEN** the gateway keeps bounded event metadata with source, name, category, duration and status and omits arguments and results from logs

### Requirement: Structured errors and privacy

The gateway MUST return failures as structured errors with a stable code, a separate message, explicit retryability and bounded details. Secrets, raw provider bodies, stack traces, host paths and tool arguments or results MUST NOT be exposed; unexpected internal failures MUST be logged and returned as generic `internal`. Structured logs MUST include task, provider, model, duration, usage, tool summary and outcome and omit prompts, messages, results and tool arguments by default.

#### Scenario: Provider authentication failure

- **WHEN** a provider returns an authentication error
- **THEN** the caller receives a non-retryable `llm_auth_failed` error without the raw provider body

#### Scenario: Unexpected internal failure

- **WHEN** an unexpected exception occurs inside the gateway
- **THEN** it is logged with internal context and the caller receives a generic `internal` error without stack traces or paths

#### Scenario: Privacy-preserving logs

- **WHEN** a task completes with tool calls and the gateway emits structured logs
- **THEN** the log contains provider, model, duration, usage, tool summary and outcome and omits prompts, messages, results, tool arguments and secrets

### Requirement: Usage and cost accounting

Each task record MUST include provider, model, attempt count, duration, tool-call summary and reported token usage and cost; when a provider reports no usage or cost and no pricing is configured, the record MUST mark it unknown. The gateway SHALL expose per-task and period aggregate usage and cost through daemon views and synced settings and status data.

#### Scenario: Known cost is aggregated

- **WHEN** tasks complete with reported usage or configured pricing within a period
- **THEN** the per-task records and the period aggregate include those values

#### Scenario: Unknown usage is marked

- **WHEN** a provider completes without reporting usage or cost and no pricing is configured
- **THEN** the task record marks usage or cost as unknown instead of zero

### Requirement: Client settings through sync

Clients SHALL receive provider metadata/status, non-secret configuration, MCP servers, tool catalog, tool groups, permission policy, pending permission requests and routing through daemon sync slices, and submit configuration, consent, refresh, permission response, cancellation and task-status requests through the daemon. Changes MUST propagate without polling; clients and plugins MUST NOT contact providers or MCP servers directly or read secrets.

#### Scenario: Settings update reaches another client

- **WHEN** one client changes routing or grants a tool source
- **THEN** another connected client observing the settings slices sees the change without polling

#### Scenario: Pending permission appears on another client

- **WHEN** one client triggers a permission request and another client observes the permissions slice
- **THEN** the second client sees the pending request and its response resolves the request for the waiting task

#### Scenario: Secret presence is synced without the value

- **WHEN** one client stores a secret for a provider or MCP server
- **THEN** other clients see the secret marked as set and receive no secret value

#### Scenario: Provider or MCP failure does not break sync

- **WHEN** a provider or MCP server is unreachable while clients sync settings and unrelated slices
- **THEN** settings and unrelated slices continue to sync and the source reports its failed status

### Requirement: Degradation without LLM or tools

Core learning operations MUST remain usable when no provider is configured, the network is unavailable, tools are not granted or providers fail; LLM tasks MUST fail or wait within budget with an explicit reason and bounded retries. A task or tool failure MUST NOT block unrelated daemon requests or sync traffic.

#### Scenario: No provider configured

- **WHEN** a task is submitted before any provider is configured
- **THEN** it fails with `provider_not_configured` and other daemon operations remain available

#### Scenario: Tool source unavailable

- **WHEN** a task requires a tool whose MCP server or web backend is unavailable
- **THEN** the task fails with an explicit error or the tool returns a structured error to the loop while other tasks and sync continue

#### Scenario: Offline provider degrades explicitly

- **WHEN** the network is unavailable and a task is submitted with a deadline
- **THEN** the gateway retries only within the deadline and reports an explicit timeout or unavailable error while sync and core requests continue

### Requirement: Queue bounds and shutdown

Pending tasks, concurrency, completed-task retention and retry timers MUST be bounded; a full queue MUST fail new tasks with `queue_full`. Graceful shutdown MUST stop accepting tasks, terminate harness process trees, MCP servers and active tools, release pending permission requests, clean or retain workspaces, and leave no orphan processes.

#### Scenario: Queue full

- **WHEN** the pending task queue is at its configured cap and a new task is submitted
- **THEN** the submission fails with `queue_full` and existing tasks are unaffected

#### Scenario: Graceful shutdown cleans up processes

- **WHEN** the daemon shuts down while a harness task or MCP tool call is running
- **THEN** harness process trees, MCP servers and active tools are terminated, pending permission requests are released, workspaces are cleaned or retained per policy and no orphan process remains

### Requirement: Built-in provider families

Built-in adapters SHALL support OpenAI-compatible HTTP, Anthropic HTTP, Ollama, headless harnesses (Claude Code, Codex, Oh My Pi, Pi) and generic ACP agents. They MUST discover models, tools and permission modes where supported, map usage and errors into the gateway taxonomy, support tool calling where available, attach the per-task MCP endpoint where supported, and run harnesses non-interactively with the selected workspace, tier, grants and permission handling.

#### Scenario: Ollama local inference

- **WHEN** a reachable Ollama endpoint is configured and a task is routed to it
- **THEN** the adapter discovers local models and completes the task without requiring an API key

#### Scenario: OpenAI-compatible structured and tool request

- **WHEN** a task with a response schema or tool calls is routed to a compatible HTTP endpoint and model
- **THEN** the adapter maps schema and tool definitions, returns tool calls to the gateway loop and maps reported usage

#### Scenario: Anthropic tool use

- **WHEN** an Anthropic model task declares tools
- **THEN** the adapter maps tool definitions to the Anthropic tool format and returns tool-use blocks to the gateway loop

#### Scenario: Headless harness invocation

- **WHEN** a task is routed to a configured Claude Code, Codex, Oh My Pi or Pi harness
- **THEN** the adapter runs it non-interactively with the selected workspace, permission tier, tool grants and internal MCP endpoint, applies a cleaned environment and terminates its process tree when cancelled or timed out

#### Scenario: Harness permission request mapped

- **WHEN** Claude Code, Codex, Oh My Pi, Pi or ACP emits a tool permission request
- **THEN** the adapter maps it to the gateway permission flow with the tool/MCP identity, applies preapprovals natively where supported and returns the allow or deny decision

#### Scenario: Generic ACP agent

- **WHEN** a task is routed to a configured generic ACP agent
- **THEN** the adapter performs the agent protocol handshake, sends the prompt, attaches the internal MCP endpoint when capabilities allow it, routes permission requests through the gateway policy and maps the final result or error

#### Scenario: Harness executable missing

- **WHEN** a configured harness command is absent when the provider is checked
- **THEN** the provider reports `not_installed` and no task can be routed to it

### Requirement: Provider registration seam

New provider types SHALL be registerable through the same contract as built-ins and become configurable and routable without changing the gateway. Registering a duplicate provider type identifier MUST fail with `conflict`. Registration through the plugin host is outside this capability, but the seam MUST be usable and testable with an in-process provider.

#### Scenario: Registered provider serves a task

- **WHEN** a test provider type is registered with its configuration schema, capabilities and client, and configured by the user
- **THEN** it appears in the provider list and completes routed tasks like a built-in provider

#### Scenario: Duplicate provider type

- **WHEN** a provider type is registered with an identifier that is already registered
- **THEN** registration fails with `conflict` and the original provider remains usable

### Requirement: Confirmed task transitions

Only durable transitions SHALL be shown as confirmed. Storage failure MUST expose a recovery reason, suspend admission and preserve manual learning.

#### Scenario: Launch write fails

- **WHEN** the running transition cannot be saved
- **THEN** no provider starts and accepted work remains recoverable without a phantom running task

#### Scenario: Completion write fails

- **WHEN** a result cannot be persisted
- **THEN** no success is acknowledged and recovery does not repeat an uncertain external effect

#### Scenario: Storage restored

- **WHEN** storage becomes writable again
- **THEN** confirmed state is reconciled before admission resumes

### Requirement: Restart admission and retry timing

Recovery SHALL preserve eligible accepted work independently of ready capacity. Retry delays MUST survive restart without extending deadlines or resetting attempt counts.

#### Scenario: Full queue

- **WHEN** ready capacity was full alongside active and delayed tasks at restart
- **THEN** eligible tasks resume within concurrency bounds without overflow failures or duplicate scheduling

#### Scenario: Backoff interrupted

- **WHEN** restart occurs before the next retry is due
- **THEN** no attempt starts early and due work becomes eligible once

#### Scenario: Expired work

- **WHEN** the deadline passes before a recovered retry can start
- **THEN** the task fails explicitly without another provider call

### Requirement: Admission at each provider call

Every gateway-controlled provider call SHALL respect the latest recorded daily spend and remaining task limits, including tool continuations, retries, repairs and fallbacks. Reported usage MUST count exactly once across cancellation, task retention and restart. Unknown cost MUST remain distinguishable from zero.

#### Scenario: Final output token consumed

- **WHEN** a tool turn consumes exactly the remaining output allowance
- **THEN** no further generation starts and the caller receives `llm_budget_exhausted`

#### Scenario: Full repair cost

- **WHEN** a repair prompt fits alone but the complete request exceeds the input allowance
- **THEN** the repair is refused before contacting the provider

#### Scenario: Concurrent daily limit

- **WHEN** another task reaches the daily cap while a task waits for a tool
- **THEN** no subsequent model turn starts until the cap is raised or the period resets

#### Scenario: Restart with partial usage

- **WHEN** a cancelled task with reported spend is pruned and the daemon restarts that day
- **THEN** the reported spend still counts once and any unpriced calls remain unknown

### Requirement: Reliable task observation

Accepted live subscriptions SHALL survive historical event eviction until release, terminal delivery or shutdown. The local daemon MUST emit bounded structured task outcomes without task content.

#### Scenario: Queued subscriber

- **WHEN** a subscribed task waits behind more tasks than the event history retains
- **THEN** its subscriber still receives the terminal outcome once

#### Scenario: Default runtime

- **WHEN** a task finishes in the standard local daemon
- **THEN** a structured outcome includes provider, model, duration, usage and tool counts without prompts, arguments, results or secrets

### Requirement: Runtime client task access

An authenticated local runtime client SHALL submit a bounded LLM task, query its status/result and cancel it through the daemon command surface, using the same validation, routing, idempotency, grant, persistence and cancellation semantics as other callers. Submission without `llm.generate` MUST fail with `unauthorized`; queries and cancellation MUST be limited to the task owner or an explicit local administrator. Runtime access MUST NOT imply tool grants.

#### Scenario: Authenticated client submits and collects a task

- **WHEN** an authenticated runtime client with `llm.generate` submits a valid chat task with its budget and deadline
- **THEN** the daemon accepts one task, returns its task identifier and status, and the same client can query the terminal result or cancel it while active

#### Scenario: Missing generation grant

- **WHEN** an authenticated runtime client without `llm.generate` submits a task
- **THEN** the submission fails with `unauthorized`, nothing is queued and no provider is contacted

#### Scenario: Cancellation stops provider work

- **WHEN** the owning client cancels a running runtime-submitted task
- **THEN** the gateway cancels the task, terminates the provider or harness work and reports a cancelled result rather than a successful answer

#### Scenario: Access does not imply tools

- **WHEN** a runtime client submits a task that requests tools without the required tool grants and consents
- **THEN** the task is refused or runs without tools under the existing grant and policy rules and never receives unrequested tool access

### Requirement: Explicit task route selection

Task submission MAY name an explicit provider configuration and model for that task. The gateway MUST validate that the configuration is enabled and the model is available or explicitly allowed by the existing route rules, apply the same capability, grant and tool-policy checks as configured routes, and capture the resolved route on the task so later routing changes affect only new tasks. When no explicit route is supplied, the configured purpose or default route MUST be used.

#### Scenario: Explicit provider and model

- **WHEN** an authorized caller submits a task naming an enabled provider configuration and an available model
- **THEN** the gateway routes that task only to the named provider and model and records that route on the task

#### Scenario: Invalid explicit route

- **WHEN** a caller names a missing, disabled or incompatible provider or an unavailable model
- **THEN** the submission fails with a structured routing error before any provider is called

#### Scenario: Default route fallback

- **WHEN** a caller submits a task without an explicit route
- **THEN** the gateway uses the configured purpose route or the default route as before

### Requirement: Persisted provider catalog snapshots

The daemon SHALL persist bounded non-secret last-known status and model catalog snapshots for configured providers across restarts. A restored snapshot MUST be marked stale and shown until a successful refresh replaces it; a failed refresh MUST preserve the last known catalog with a safe diagnostic. Secrets, raw provider bodies and host paths MUST NOT be persisted in the snapshot.

#### Scenario: Restart preserves the last catalog

- **WHEN** an enabled provider has a known model catalog and the daemon restarts
- **THEN** the provider is visible with its last known status and catalog marked stale before any probe runs, instead of appearing unreachable with an empty catalog

#### Scenario: Failed refresh preserves last known catalog

- **WHEN** a provider refresh fails after a previous successful catalog discovery
- **THEN** the provider keeps the previous catalog marked stale, reports a bounded safe diagnostic and does not present an empty catalog

#### Scenario: Corrupt or oversized cache is ignored safely

- **WHEN** persisted provider catalog data is corrupt, incomplete or beyond the configured bound on startup
- **THEN** the daemon starts normally, ignores the unusable cache and does not fail provider configuration loading

#### Scenario: Persisted snapshots contain no secrets

- **WHEN** a provider snapshot is persisted or restored
- **THEN** it contains no API keys, runtime tokens, host paths or raw provider response bodies, only non-secret status, diagnostic, capabilities and model metadata

### Requirement: Real harness model discovery

Built-in harness providers, including `omp`, SHALL discover their model catalog through the harness's safe non-interactive model-listing capability on explicit or bounded background refresh. Discovery MUST NOT send prompts, enable tools or mutate harness auth or session state, and MUST be bounded in time and output.

#### Scenario: `omp` discovers its models

- **WHEN** a configured `omp` provider is refreshed and its CLI lists models successfully
- **THEN** the provider catalog contains the discovered models with ids, labels and available metadata, and includes the configured default model once

#### Scenario: Unauthenticated or missing harness

- **WHEN** the harness executable is missing, reports no authenticated models or returns unsupported output
- **THEN** the provider reports `not_installed` or `unauthenticated` with a safe diagnostic, keeps any previous catalog and does not start installation or sign-in

#### Scenario: Discovery is bounded and harmless

- **WHEN** model listing times out, emits oversized or malformed output or fails
- **THEN** the probe completes within its bounds, does not crash the daemon, does not run a prompt or tools, and reports a safe failure while preserving the previous catalog

### Requirement: Manual models and catalog curation

Provider configuration SHALL allow bounded manual model entries and hiding discovered model ids. The effective catalog MUST merge discovered and manual models without duplicate ids, exclude hidden models and keep the configured default model available. Invalid manual entries or hiding the active default MUST be rejected with a safe field error.

#### Scenario: Add a manual model

- **WHEN** a learner saves a valid manual model entry for a provider
- **THEN** the effective catalog shows the manual model alongside discovered models and the entry is available for selection

#### Scenario: Hide and restore a model

- **WHEN** a learner hides a discovered model and later removes the hide rule
- **THEN** the model disappears from selection and returns to the effective catalog without removing discovery data

#### Scenario: Reject duplicate, blank or default-hiding entries

- **WHEN** a learner saves a blank manual id, a duplicate id or tries to hide the configured default model
- **THEN** the change is rejected with a safe field explanation and the previous effective catalog remains in effect

### Requirement: Provider type metadata exposure

The daemon SHALL expose read-only metadata for every registered provider type: type id, label and declarative configuration fields including kind, key, label, description, placeholder, default, required, visibility rules, select options, number bounds and secret markers. Metadata MUST be ordered, bounded, secret-free and available to authenticated clients.

#### Scenario: Built-in provider metadata is available

- **WHEN** an authenticated client requests provider type metadata
- **THEN** it receives the registered built-in types, including `omp` with its command, model, timeout, host-consent and mode fields and select options

#### Scenario: Metadata matches validation

- **WHEN** a client renders and submits a provider configuration from metadata
- **THEN** the same required fields, defaults, visibility rules, options and bounds are enforced by daemon validation

#### Scenario: Unknown or malformed metadata request

- **WHEN** a client sends a malformed metadata request or requests a type that is not registered
- **THEN** the request is rejected safely or the unknown type is omitted without exposing internal errors, secrets or environment values

### Requirement: Stable daemon identity for catalog scoping

The daemon SHALL expose a stable non-secret instance identity that survives restarts and is independent of endpoint, PID and runtime token. Clients SHALL use this identity to scope persistent catalog caches; the identity MUST NOT contain secrets, host paths or user data.

#### Scenario: Identity survives restart and endpoint change

- **WHEN** the same daemon data directory restarts or is reached through a different endpoint
- **THEN** the exposed identity is unchanged and a client can reuse its cached catalog for that daemon

#### Scenario: Token rotation does not change identity

- **WHEN** the runtime token changes while the daemon data directory remains the same
- **THEN** the catalog identity remains stable and no token value is derived into or stored with it

#### Scenario: Missing or changed identity resets cache scope

- **WHEN** a client connects to a daemon with a different identity or one that exposes no usable identity
- **THEN** cache entries do not cross daemon identities and the active catalog view resets safely
