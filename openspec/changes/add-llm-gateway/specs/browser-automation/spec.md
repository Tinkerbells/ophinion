# Spec Delta

## Purpose

Give models, tasks and plugins browser automation through a daemon broker and registered browser hosts, with workspace-bound tabs, explicit permission grants, isolation, bounded resources and structured errors.

## ADDED Requirements

### Requirement: Browser broker and hosts

The daemon SHALL provide a browser broker that executes browser automation commands on registered hosts. A local daemon host with a dedicated profile SHALL be built in; connected clients MAY register through the `browser_host` capability using the same host contract. Host registration MUST be bounded, and disconnect MUST fail pending requests and release tabs.

#### Scenario: Local browser host is available

- **WHEN** the browser automation dependency and browser binary are installed and a task requests a browser tool
- **THEN** the daemon uses its local browser host and returns the command result without requiring a connected client

#### Scenario: Local browser host is unavailable

- **WHEN** the local browser binary or dependency is missing and a browser command is requested
- **THEN** the command fails with `browser_host_unavailable` and the daemon reports host status without installing anything

#### Scenario: Connected host registration

- **WHEN** a connected client registers with the `browser_host` capability and a supported command set
- **THEN** the broker lists that host and can route eligible commands to it

#### Scenario: Host disconnects

- **WHEN** a browser host disconnects while commands are pending
- **THEN** each pending command fails with `browser_no_host`, the host is removed from the list and its tabs are released

#### Scenario: Unsupported command

- **WHEN** a command targets a host that does not declare support for that command
- **THEN** the broker returns `browser_unsupported_command` without sending the command to the host

### Requirement: Browser tool catalog

The daemon SHALL define a canonical `browser_*` tool catalog covering hosts, tabs, navigation, snapshots, input, screenshots, upload, logs, evaluation, scrolling, resizing and tab closing, matching its host command set. Each tool MUST declare metadata, schemas and permission requirements and SHALL be exposed only when the browser group is enabled and granted.

#### Scenario: Browser tool catalog is listed

- **WHEN** the browser group is enabled and a caller has browser access
- **THEN** browser tools appear in the task toolkit and in the core tool catalog with schemas and metadata

#### Scenario: Browser group disabled

- **WHEN** the browser group is disabled in daemon tool settings
- **THEN** no `browser_*` tool is offered to models or the internal MCP endpoint, and browser command requests are refused

#### Scenario: Tool result is structured

- **WHEN** `browser_snapshot` or `browser_list_tabs` succeeds
- **THEN** the result returns bounded structured data with stable fields and a text projection for model consumption

#### Scenario: Screenshot result

- **WHEN** `browser_screenshot` succeeds on a supported host
- **THEN** the result includes a PNG image block within the byte cap and structured metadata without duplicating the base64 payload in text

### Requirement: Host selection and tab affinity

The broker SHALL select a host for `browser_new_tab` deterministically: a valid explicit `browserHostId`, then the task workspace's host, then the sole eligible host; otherwise it MUST fail `browser_host_ambiguous` with eligible hosts. Commands on a `browserId` MUST route to its owning host, with unknown or cross-workspace tabs failing `browser_tab_not_found`. Hosts and pending requests MUST be bounded.

#### Scenario: Explicit host selection

- **WHEN** a caller passes a valid `browserHostId` to `browser_new_tab`
- **THEN** the broker opens the tab on that host

#### Scenario: Ambiguous host

- **WHEN** two or more hosts can open tabs and the task has no host affinity and passes no `browserHostId`
- **THEN** `browser_new_tab` fails with `browser_host_ambiguous` and includes the eligible hosts

#### Scenario: Affinity on existing tab

- **WHEN** a command targets a `browserId` created on host A while host B is also registered
- **THEN** the broker routes the command to host A

#### Scenario: Unknown tab

- **WHEN** a command targets a `browserId` that no registered host owns
- **THEN** the broker fails with `browser_tab_not_found`

### Requirement: Workspace binding and tab isolation

Each browser tab SHALL be bound to the calling task's workspace or browser context. `browser_list_tabs` MUST show only tabs visible to that workspace, `browser_new_tab` MUST open in that workspace context, and a task MUST NOT be able to operate another workspace's tabs through tab IDs. Local browser contexts MUST use a dedicated profile without user cookies, history, extensions, saved passwords or daemon secrets. Tab count per context and per workspace MUST be bounded.

#### Scenario: Tabs scoped to workspace

- **WHEN** workspace A and workspace B each open tabs and a task in workspace A lists tabs
- **THEN** only workspace A's tabs are returned

#### Scenario: Cross-workspace tab denied

- **WHEN** a task in workspace A passes a `browserId` belonging to workspace B
- **THEN** the command fails with `browser_tab_not_found` and workspace B's tab is unaffected

#### Scenario: Dedicated browser profile

- **WHEN** the local browser host starts a browser context for a workspace
- **THEN** it uses an isolated profile with no user cookies, history, extensions or saved credentials

#### Scenario: Tab limit reached

- **WHEN** a workspace attempts to exceed the configured tab limit
- **THEN** `browser_new_tab` fails with `browser_tab_limit` and existing tabs remain usable

### Requirement: Browser permissions and consent

Browser tools MUST be disabled by default. Invoking them requires an `llm.tools` caller grant, an enabled browser group and an explicit route/task browser grant; `browser_evaluate` needs an elevated grant and uploads MUST read only workspace files. A task MUST NOT exceed route policy; revocation cancels active commands and releases tabs. Harness-native browser tools remain under the harness tier and browser grant.

#### Scenario: Browser not granted

- **WHEN** a task requests a browser tool and the route lacks a browser grant
- **THEN** the tool is not offered and no browser host or tab is created

#### Scenario: Evaluate requires elevated grant

- **WHEN** a task requests `browser_evaluate` without the elevated browser-evaluate grant
- **THEN** the command is refused with `unauthorized` and no page script runs

#### Scenario: Upload restricted to workspace

- **WHEN** a caller requests `browser_upload` with a path outside the task workspace
- **THEN** the request fails with `unauthorized` or `invalid_request` and no host file is read

#### Scenario: Revocation releases browser work

- **WHEN** the user revokes the browser grant while a browser command or browser-using task is active
- **THEN** the gateway cancels the command or task and closes tabs created for it

### Requirement: Safe navigation and private destinations

The broker and hosts MUST accept only `http` and `https` targets and reject other schemes. Like web tools, loopback, private, link-local, unique-local and metadata destinations MUST be rejected by default unless private-network access is explicitly granted; redirects MUST be revalidated. Denied navigation MUST fail `browser_navigation_rejected` without contacting the destination.

#### Scenario: Non-web scheme rejected

- **WHEN** a caller navigates to a `file://` or `javascript:` URL
- **THEN** the command fails with `browser_navigation_rejected` and no page navigation occurs

#### Scenario: Private address rejected by default

- **WHEN** a caller navigates to a loopback, private, link-local or metadata address without private-network consent
- **THEN** the command fails with `browser_navigation_rejected` and no request reaches that address

#### Scenario: Redirect revalidation

- **WHEN** an allowed public URL redirects to a denied private destination
- **THEN** the redirect is blocked and the command fails with `browser_navigation_rejected`

### Requirement: Bounded browser execution and cleanup

Every browser command MUST enforce a per-command timeout (default 15 s), bounded result/screenshot/log/snapshot/eval sizes and bounded concurrency. Browsers, tabs and pending requests MUST be cleaned up on task end, cancel, timeout and daemon shutdown. Limit violations MUST fail with a distinct bounded error and MUST NOT block other commands or the daemon.

#### Scenario: Command times out

- **WHEN** a browser command does not complete within its timeout
- **THEN** the broker fails it with `browser_timeout`, clears the pending entry and releases any task resources still held by that command

#### Scenario: Oversized result is bounded

- **WHEN** a page snapshot, screenshot, log list or evaluate result exceeds its byte cap
- **THEN** the result is truncated or rejected with an explicit bounded marker and cap metadata

#### Scenario: Task end cleans tabs

- **WHEN** a task finishes, fails, is cancelled or its deadline expires
- **THEN** tabs and contexts created for that task are closed and pending commands are cleared

#### Scenario: Shutdown cleans browser resources

- **WHEN** the daemon shuts down with open tabs or pending browser commands
- **THEN** pending commands are failed/released, browser contexts are closed and no orphan browser process remains

### Requirement: Browser errors and privacy

Browser failures MUST use structured errors with stable codes and bounded details; page content, titles, URLs, screenshots, arguments and secrets MUST NOT be logged or exposed in errors by default. Default logs record host, command, duration and status only.

#### Scenario: Structured error on unknown command

- **WHEN** a caller invokes a browser command the host does not support
- **THEN** the error has code `browser_unsupported_command`, a bounded message and no stack trace or host paths

#### Scenario: Internal failure is contained

- **WHEN** a browser host adapter throws unexpectedly
- **THEN** the broker logs internal context, returns generic `internal` to the caller and keeps other hosts operational

#### Scenario: Privacy-preserving browser logs

- **WHEN** browser commands run with pages that contain text or URLs
- **THEN** default logs contain host, command, duration and status and omit page content, URLs, titles, screenshots and arguments

### Requirement: Composition with LLM tools and MCP

The browser tool catalog SHALL be a built-in tool source in the gateway tool runtime, usable by the model tool loop and exposed over the per-task internal MCP endpoint to harnesses and plugins when granted. Tool names, metadata, grants and permission requests MUST use the same core tool catalog and permission flow as other tool sources; browser commands MUST share task deadline, tool-call cap and cancellation.

#### Scenario: Model calls browser tool

- **WHEN** a model-API task with browser tools granted emits a `browser_new_tab` tool call
- **THEN** the gateway executes it through the broker and returns the bounded result to the model loop

#### Scenario: Harness uses core browser tools over MCP

- **WHEN** a harness task is granted browser tools and its adapter attaches the internal MCP endpoint
- **THEN** the harness can discover and call the granted `browser_*` tools under the same task policy

#### Scenario: Tool-call cap and deadline apply

- **WHEN** browser commands keep the model or harness loop busy until the task tool-call cap or deadline
- **THEN** the gateway stops the loop, cancels active browser commands and returns `llm_tool_limit` or `llm_timeout`
