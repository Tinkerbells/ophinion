# Ophinion — system design

> System design at the direction level: requirements, component boundaries, scale estimates,
> reliability, and upgrades. Implementation details (schemas, APIs, specific mechanisms) don't
> belong here — they live in OpenSpec changes (`openspec/changes/*/design.md`) and `tasks.md`.
> Product scope and goal — `docs/direction.md`; if they disagree, `direction.md` wins.

## 1. Requirements

**Functional (from v1 `direction.md`):**

- one learning loop: goal → concept graph with prerequisites → diagnostics → session → evidence → repetition → frontier;
- material, goal description, and chat are entry points into the same loop;
- with tutor consent, the agent leads the lesson through conversation and in-message interactions;
  diagnosis, practice, tests and feedback never require another destination;
- plugin-first: the core owns the loop, first- and third-party plugins share one contract;
- clients: React Native + Expo (web, iOS, Android, desktop), state — MobX, transport — WebSocket;
- with all plugins disabled, the app remains a working trainer.

**Non-functional:**

- **Single user, local daemon, thin clients.** The daemon is the single source of truth.
- **No distributed writers.** Client conflicts are resolved in one place, not over the network.
- **Works without network and without LLM.** The core (graph, questions, attempts, repetition, statistics)
  is available without external calls; LLM features degrade instead of blocking the loop.
- **Trusted plugins without a sandbox.** A plugin gets access only through the core; installing
  or updating one with new capabilities happens after explicit consent.
- **Cross-platform without visual forks.** Behavior differs, not the design.
- **Data survives process crashes and version upgrades.** History is never rewritten by plugins.

## 2. Scale and estimates

Dimension — one user. The bottleneck is not QPS but history size and the number of LLM calls.

Assumptions (verify in the pilot, don't treat as guarantees):

- 30 sessions per day, up to 100 attempts per day at peak; an attempt record with metadata ~2 KB;
- graph — up to 5,000 concepts, ~1 KB per concept;
- target 1–3 LLM calls per guided attempt, each 1–5 s; peak — a few concurrent calls;
- 1–3 clients connected to the daemon.

| Item                         | Estimate                                           | Conclusion                              |
| ---------------------------- | -------------------------------------------------- | --------------------------------------- |
| Attempt journal              | 100 × 2 KB = 200 KB/day → ~75 MB/year              | one local store, no sharding            |
| Concept graph                | 5,000 × 1 KB ≈ 5 MB                                | fully in daemon memory                  |
| Guided attempts              | 100 × 3 calls ≈ 300/day at target, excluding setup | bounded pool and budgets in the gateway |
| Sync delta                   | ~1900 bytes/event × 100 events/day, to 1–3 clients | WebSocket without compression or caches |
| Materials (textbooks, files) | dominate by volume, user-owned                     | outside the core; supplied by plugins   |

The heavy unit of work is not a request but **LLM generation** (program, extraction, answer grading):
seconds, external dependency, money. It is moved out of the synchronous measurement and session path.

The controlled teaching and assessment path used four requests (two per turn), or 400/day if
all 100 attempts followed that path. Measure continuations, retries and catalog discovery as well
as initial calls; count program setup and side questions separately. Selecting an option, opening
saved work, checking a fixed answer against a stored key and confirming a rating need no model.

## 3. Components and boundaries

| Block       | Owns                                                                                                                                                                                                                                                                                              | Does not do                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Daemon core | evidence journal, mastery state, repetition queue, daily plan, graph and its integrity, secrets and LLM access, storage, transport, plugin host                                                                                                                                                   | draw UI, dictate exercise appearance        |
| Plugin      | proposes: generation, sources, exercise types, session modes, statistics, chat                                                                                                                                                                                                                    | write to the journal and scheduler directly |
| Client      | MobX models, view models, subscriptions to state slices, UI through the design system                                                                                                                                                                                                             | store truth, call LLM directly              |
| LLM gateway | calls, provider and harness adapters, model tool-calling loop, core tool catalog served over a per-task internal MCP endpoint, built-in web tools, MCP tool sources, plugin/core tools, permission prompts and policies, budgets, timeouts, retries, cost accounting, workspaces, tool-call audit | know the learning domain                    |
| Plugin host | installation, versions, capabilities, lifecycle                                                                                                                                                                                                                                                   | isolate a plugin as untrusted code          |

Boundary rule: **a plugin proposes, the core records**. Any state change goes through a core
transaction; disabling a plugin never leaves the core inconsistent.

### Learning widget contributions

- Plugins register versioned widget metadata descriptors on the `learning.widget` extension
  point. The descriptor owner must equal the contributing plugin identifier, the contribution
  identifier is the lowercased widget name, built-in block and action names and core owners are
  reserved, and a duplicate owner/name identity fails without replacing an existing descriptor.
- A descriptor is bounded plain data: owner, name, version `1`, kind (`ordering`, `matching`,
  `codeTrace`), description, example, declared events and readable fallback text. Unknown fields,
  accessors and callbacks are rejected. Only the host-approved `selection.change` event exists;
  ordering and matching declare it, while static code traces declare no events.
- Host readers expose at most 32 currently active, owner-checked and compatible version `1`
  contracts. Stopping, disabling, removing or closing a plugin removes its contributions, and a
  stale disposal cannot remove a replacement registration.
- Native clients register real typed renderer components keyed by `owner/Name@version`; duplicate
  registration fails without replacement. A missing or incompatible renderer resolves to the
  readable fallback and manual answer path instead of executing another version.

### Adaptive exercises

The daemon keeps immutable question revisions and private rubrics separate from chat. A chat card pins the question versions, option identities, submitted work and help level. Publishing a question records exposure in the same transaction. Source withdrawal removes access to the material, not to the evidence already recorded. Manual practice does not require a plugin. Active mode contributions provide bounded teaching criteria, never executable grading code or authority to write progress.

Generation runs as a consented, budgeted, tool-free job. Its private output is not a client task stream. Batch candidates need inspection and approval. A one-off revision stays in its originating lesson unless separately reviewed and promoted. Neither path changes the learning plan. Tests withhold keys, hints and comparisons until final submission.

Each confirmed item has its own journal receipt. If a shutdown separates journal commit from chat projection, recovery advances only that assessment. Replay and restore use the recorded question identity, format and assistance; they need no bank, plugin or provider. Older records retain their original meaning. Upgrades start with an empty bank and no invented exercise history.

### Teaching through conversation

The tutor plugin chooses how to teach from bounded plan, gap and progress views. It proposes
new graph structure through the existing review path. The core validates eligibility and the
reviewed revision before applying any change. A lesson can ask for help with a prerequisite;
it cannot silently switch focus, grant itself access or substitute its own mastery estimates.

The client renders a validated composition of installed widgets and formatted text. Only basic
contracts travel with routine requests. Discovery of specialist widgets is scoped to the task,
client support and current grants. The host owns focus, density, submission and confirmation.
Model text, raw markup and partial output are never commands. Interrupted output has no active
controls. Exercise criteria stay with the daemon until the relevant feedback boundary.

Optional generated demonstrations are untrusted illustrations. They run only on explicit launch
in a disposable, resource-limited environment with no ambient authority, external communication
or route to privileged actions. A static explanation remains available without execution. This
boundary does not change the trust model for installed plugins.

### Local runtime endpoint and instance identity

- The daemon serves the authenticated runtime protocol over a local IPC endpoint: a Unix domain
  socket on POSIX or a named pipe on Windows, reachable only by the current user. Loopback TCP
  configuration remains supported and keeps the same token handshake, origin allowlist, frame
  bounds and shutdown rules. On POSIX the default socket is `<dataDir>/runtime/daemon.sock`
  (runtime directory 0700, socket 0600); a path beyond the platform limit falls back to an
  owner-only directory under the system temp directory keyed by a hash of the canonical data
  directory. `OPHINION_DAEMON_ENDPOINT` selects an explicit endpoint and
  `OPHINION_DAEMON_DESKTOP_MANAGED=1` marks the instance as desktop-managed.
- One live daemon per data directory: `<dataDir>/runtime/instance.lock` is created exclusively
  with `{ pid, startedAt }` before stores open. A lock naming a live process refuses a second
  start with a clear error naming the data directory; a lock left by a dead process is stale and
  replaced.
- After accepting connections the daemon atomically publishes `<dataDir>/runtime/instance.json`
  (mode 0600, temp file + fsync + rename) with `pid`, `startedAt`, endpoint `{ kind, path }`,
  `protocolVersion`, `serverVersion` and `desktopManaged`. It never contains the runtime token.
  Clean shutdown removes the record and lock; a crash leaves them to be replaced at next start.
- The runtime protocol covers typed study entries, tutor effects and sessions without a model.
  An authenticated `runtime.shutdown` request is acknowledged
  with `runtime.shutdown.response` before the existing graceful shutdown path runs.
  Unauthenticated or pre-handshake requests are rejected without stopping the daemon.

## 4. Data and state

- **The journal is the source of truth for learning.** Confirmed attempts and graph edits are
  append-only events. Mastery, queue, plan and statistics are derived from the journal.
- **Chat is the primary trainer.** A session has at most one active step. Its first committed step
  or conversation turn saves the session. SQLite holds the ordered transcript, pinned prompt,
  submitted answer revision, assistance and projected outcome. Previewing a plan is not a write.
  The window holds unsent answers, selections and questions separately, scoped to the daemon,
  session and relevant prompt. Only submitted work crosses clients.
- **One pending interaction, not a second trainer.** A committed assistant message can request
  input for the active step. Its identity, revision, visible content, origin and response survive
  restart independently of any provider process. An assessment block has one active question
  at a time; submitted items awaiting the final review are not parallel active steps. Daily effort
  and mastery use confirmed evidence, never widget clicks or the number of questions displayed.
- **Confirmation crosses two stores.** The learning writer validates the step, concept incarnation
  and answer revision before appending evidence. A stable step receipt survives replay, compaction,
  learning backup and chat deletion. A competing rating cannot create a second attempt. On startup
  the daemon reconciles unfinished chat entries against receipts before serving subscriptions.
  After a lost response the client recovers committed state rather than guessing or resubmitting.
- **New daemon-owned state has one transactional database.** Daemon state other than the learning
  journal and existing LLM files (starting with persisted chat sessions) lives in a shared local
  SQLite database at `<dataDir>/daemon.db` with named schema modules, forward-only migrations,
  owner-only files, write-ahead logging, full-sync durability and pre-upgrade backups. Existing
  learning and LLM stores are not migrated by this layer.
- **One writer — the daemon.** A client sends an intent (transaction), the daemon validates
  and records it. This removes distributed consistency and cache races.
- **The cache is not a separate layer but derived state in daemon memory.** No invalidation needed:
  after a write, derived state is recomputed from the changed prefix of the journal; on startup —
  from a snapshot plus the journal tail.
- **Snapshots and compaction** speed up startup and recovery; the journal remains the source of truth.
- **State migrations** are forward-only, with a mandatory snapshot before migration; the daemon refuses
  to start on data it does not understand instead of guessing.
- **Backup** is a consistent export of the learning store: a versioned snapshot, the matching journal
  and replay evidence (accepted and refused transaction outcomes) through one committed position,
  with format and data-schema versions plus per-file checksums. It restores into a fresh
  installation without the original working directory. Target: losing no more than the last
  unbacked-up transactions; recovery — on a new machine from backup. Exact RPO/RTO numbers are
  refined in the pilot.

## 5. Client–daemon synchronization

Chat, diagnostics, Graph and Settings share one authenticated transport per window. Desktop uses
its local bridge; web and native require explicit connection. The trainer needs a daemon, not a
model, generation grant or plugin. Graph and Settings remain optional. The transcript subscription
restores active work even outside the latest page. A fork freezes the selected prefix and has no
claim on the original step. Ordinary model requests exclude study entries and private drafts.

- A client subscribes to **slices** of state and receives a stream of changes; no polling.
- Client changes are transactions with a monotonic local id; the daemon responds with
  an acknowledgement or a rejection with a reason.
- The daemon maintains a monotonic **sync id**; the client remembers the last applied one. On a gap
  (disconnect, reconnect) the client reports its id and receives a delta, and on too large
  a gap — a snapshot and a reset of local state.
- Optimistic client changes roll back when a transaction is rejected; the UI must show
  "unconfirmed" and "rejected" states.
- Offline sync is out of v1, but the event model and sync id are designed so it can be added
  without changing the source of truth.

## 6. Asynchronous work and degradation

- The synchronous session path contains only the core and local data. Program generation, document
  extraction, model-assisted grading and LLM calls are tasks in the gateway queue.
- **Wait for the learner outside the gateway.** Commit a validated question with its successful
  turn and release inference resources. A side question can run without resolving the pending
  interaction. The daemon accepts a matching submission once, saves it before inference and
  delivers it as the logical result of the original request. A continuation uses fresh authorization,
  current revisions, the approved route and remaining budget. A lost acknowledgement, restart or
  replay cannot authorize another charge. Uncertain dispatch requires reconciliation or explicit
  retry. On refusal or failure, keep the submitted work available for manual resolution.
- Model tool calls run in the gateway tool loop against granted tool sources: built-in web search
  and page reading, configured MCP servers, core and plugin tools served over a per-task internal
  MCP endpoint, and harness-native tools. Harnesses run their own tool loops under a declared
  permission policy in a core-provisioned workspace and may receive the same core tool catalog
  over that MCP endpoint. Tool calls that are not preapproved follow the route's `ask` or `deny`
  policy: with `ask` the task waits in an explicit awaiting-permission state while the request is
  published through sync and bounded by its deadline; unattended tasks use `deny`. Every run is
  bounded by tool-call count, time and budget, and shutdown cancels calls and terminates harness
  and MCP processes and workspaces.
- The task queue lives in the daemon and survives restart (a task is either completed or retried;
  a write side effect is idempotent by transaction id).
- Every LLM call has a budget and timeout; budget exhaustion is an explicit error to the user,
  not a silent "no answer".
  The gateway checks the current local day's recorded spend before each call, including tool
  continuations, retries, repairs and fallbacks. Raising the cap or starting a new day allows
  calls again. Calls already in flight can still incur charges. Unpriced calls count as unknown,
  not free. Removing a completed task does not reset daily spending.
- **Stepwise degradation:** no network/LLM → manual graph, questions, and repetitions work, generation
  waits; a plugin failed or is disabled → its panels and tasks are unavailable, the core and other plugins
  work; a tool source or MCP server unavailable, or a tool not granted → the affected task fails
  with an explicit reason while the rest of the loop works; a client disconnects → the session
  continues in another client, progress is not lost.

## 7. Reliability and recovery

| Failure                            | What happens                                                      | Recovery                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Daemon crash                       | an unfinished transaction is not committed                        | start from snapshot and journal tail; clients reconnect from the last sync id                                                                                                                                                                                                                    |
| WebSocket disconnect               | the client sees stale data                                        | reconnect and delta by sync id; on a large gap — snapshot                                                                                                                                                                                                                                        |
| LLM unavailable / error            | tasks don't fail, they wait/retry within budget                   | the loop works in manual mode; the user sees the reason                                                                                                                                                                                                                                          |
| Tool source timeout or crash       | tool call fails with a bounded error; server process is restarted | the task continues or fails explicitly; the daemon stays healthy                                                                                                                                                                                                                                 |
| Tool-using provider exceeds budget | task stops and its tool calls are cancelled                       | the loop works in manual mode; the user sees the reason                                                                                                                                                                                                                                          |
| Plugin throws during a request     | the error is contained at the plugin boundary                     | the core and other plugins work; the plugin is marked failing                                                                                                                                                                                                                                    |
| Incompatible client version        | handshake rejects or restricts capabilities                       | update the client; the daemon does not corrupt data                                                                                                                                                                                                                                              |
| Disk loss                          | local store is lost                                               | restore from the latest consistent backup; writes after the backup boundary are not recoverable; clients reset stale cursors                                                                                                                                                                     |
| Restore from backup                | restored history ends at the backup commit boundary               | clean restore into a fresh data directory only: validates versions, checksums, snapshot + journal tail, replay evidence and sync-id boundary before installing the store with one rename; an existing store is refused, never overwritten; clients discard stale cursors and load full snapshots |
| Upgrade with migration             | risk of data corruption                                           | pre-upgrade snapshot and untouched raw store kept before migration, forward-only migration; rollback = restore the pre-migration backup into a separate clean data directory and run the previous version there                                                                                  |

Availability is not expressed in "nines": this is a local app. Health is measured by whether
the loop is available without network and whether recorded attempts are lost.

## 8. Observability

- The local daemon writes task outcomes and queue health events to `runtime/daemon.log` under
  the data directory. It keeps one rotated copy, with a default limit of 1 MiB per file.
  A log write failure does not interrupt learning or generation.

- Structured daemon logs: transactions and their rejections, plugin start/stop, LLM calls
  (duration, outcome, cost), tool-call events (source, name, category, duration, status; arguments
  and results excluded by default), permission decisions (tool, decision, duration; input
  excluded), recovery after restart, migrations.
- Local metrics: journal size, startup time, task queue depth and age, LLM errors,
  disconnect and sync-id recovery counts, rejected transaction count.
- Alerts only where the user can still act: the queue grows and stalls,
  LLM spend approaches the budget, the journal stops writing, sync fails to recover
  beyond a reasonable threshold. Response: stop accepting new tasks, show the reason,
  offer manual mode.
- Traces of one "question → answer → write → frontier recalculation" cycle by transaction id;
  enough to debug scheduler regressions.

## 9. Upgrade and migration

- On upgrade, retained task usage seeds the daily spending ledger. Charges from tasks already
  deleted before the upgrade cannot be reconstructed. Back up the entire `llm/` directory
  with the daemon stopped and restore it together with the matching binary on rollback.
  If a complete spending record is corrupt, provider calls stay blocked until the ledger is
  repaired and reloaded. Do not delete `llm/usage.log` to clear the error.

- Daemon and clients upgrade independently; the protocol is versioned, incompatible pairs
  are rejected at handshake with a clear message before exchanging incompatible transcript entries.
  Preserve authenticated graceful shutdown. The desktop host ships with its
  matching bundled daemon: it attaches to a compatible live daemon, leaves an incompatible
  non-managed daemon running, and replaces an incompatible desktop-managed daemon. Existing
  loopback TCP configuration stays supported.
- Plugins declare contract version compatibility and a list of capabilities; an update
  that expands capabilities requires user consent. A server plugin relying on the activation
  lifetime signal (`context.signal`) must require a host version whose contract provides it in
  `requirements.ophinion`; plugins that ignore the signal remain compatible with earlier hosts.
- The daemon state schema migrates forward only; the daemon checks the data version before
  starting and refuses to work on a newer version than it knows. Backup export records its format
  and data-schema version; another binary refuses backups from a newer format or schema before
  touching its store.
- The shared daemon database records each schema module's version and minimum-reader version and
  refuses to open a database whose registered module requires a newer reader than the daemon knows
  before writing to it. Additive newer schemas whose minimum-reader version is within the known
  migrations remain readable, schema records for unknown modules are ignored, and malformed schema
  metadata is refused. Before applying pending migrations to an existing database it writes and
  verifies a pre-upgrade backup beside the database; a failed backup aborts the migration. A
  brand-new empty database initializes without a backup, and existing learning/LLM store backups
  remain separate.
- Before a forward migration the daemon preserves the pre-upgrade raw snapshot and journal
  untouched, and a pre-migration backup can be exported for restore into a clean directory.
- A broken upgrade rolls back to the pre-migration snapshot and untouched journal with the previous
  binary; the existing journal is never rewritten and history after the backup boundary is not
  restored by an older backup.
- Clean restore accepts only a fresh learning store: an existing `<dataDir>/learning` directory is
  refused rather than overwritten. The backup is validated in a staging directory — versions,
  checksums, journal sequence, snapshot plus journal tail replay, replay evidence and sync-id
  boundary — then installed with one rename; validation failure leaves no store or restore
  artifacts behind.
- Rollback from a backup does not replace an active store in place: restore the backup into a
  separate clean data directory and start the previous binary against it.
- After any restore clients reset stale cursors: restored data is a new history boundary, the
  daemon publishes fresh collection epochs, and pre-restore cursors are rejected in favour of a
  full snapshot instead of silently continuing from an older position.

## 10. Deliberately not doing

- No replicas, sharding, distributed cache, or CDN — a single writer and local data
  don't create these bottlenecks.
- No microservices or message broker: the task queue is part of the daemon.
- No plugin sandbox: the model is trusted plugins with explicit consent.
- No embedded IDE, terminal, console, or arbitrary shell UI inside the app; the app runs no learner
  submissions or exercise code. Isolated demonstrations cannot act as runners or tools.
  Model tools come from granted web tools, configured MCP servers,
  core/plugin tools over the internal MCP endpoint and harness-native tooling under explicit
  permission policies. No built-in browser broker/host in v1; browser automation is deferred and
  available only through configured MCP or harness-native tools.
- No background sync across devices or offline mode (protocol direction only).
- No SLA promises on LLM providers; degradation is mandatory, guarantees apply only to the core.

## 11. What to verify in the pilot

- Actual attempt record size and journal volume over a month of sessions.
- Actual number and duration of LLM calls per session, behavior on timeouts and failures.
- End-to-end study without mode selection, including an interruption, a corrected misconception,
  a restart and a due review. Check short viewports with a keyboard and more than one client.
- Transcript storage and sync volume including widgets, test blocks and demonstrations; verify
  that waiting for an answer consumes no provider slot and replay runs no generated content.
- Recovery after killing the process mid-transaction and mid-generation task.
- Client recovery after missed deltas and after a long offline period (snapshot).
- Plugin update with new capabilities: consent, refusal, disable.
