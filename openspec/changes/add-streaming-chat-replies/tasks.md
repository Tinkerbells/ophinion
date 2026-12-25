# Tasks

## 1. Contract, capabilities and references

- [x] 1.1 Review the pinned Paseo v0.22.4 and T3 Code reference paths in `design.md`, choose which pipeline, disclosure and streaming-row structures to adapt or reimplement, and record the selected upstream paths, revision and provenance plan (Apache-2.0 for Paseo, MIT for T3 Code, modification headers and `THIRD_PARTY_NOTICES.md` sections). Verify no Paseo/T3 branding, state models or frameworks enter the plan.
- [x] 1.2 Extend protocol LLM capability and provider-event types with displayable reasoning streaming (`reasoningStream` capability, reasoning delta event), keeping the existing `streaming` capability and provider-setting override pattern additive. Verify protocol schema/type tests cover valid, absent (false-equivalent) and malformed capability values and existing provider snapshots still validate.
- [x] 1.3 Add the `llm.taskContent` sync stream descriptor and wire schemas for the snapshot (`attempt`, `segment`, `seq`, accumulated text, accumulated reasoning, status, truncated) and live delta frames (`attempt`, `segment`, `seq`, kind, delta), reusing the existing sync cursor/epoch/update envelope. Verify protocol contract tests for request/response/update round trips, malformed and unknown payload rejection and sync stream descriptor conventions.

## 2. Provider streaming and reasoning deltas

- [x] 2.1 Implement reasoning delta emissions and streaming wiring in the HTTP provider adapters (`anthropic`, `openai-compatible`, `ollama`): request streaming when the provider capability allows it, emit text deltas and displayable reasoning deltas from each native stream, keep non-streaming behavior when disabled, and report accurate capabilities. Verify adapter unit tests with fake SSE/NDJSON streams for text and reasoning ordering, structured output, tool calls, non-streaming fallback, capability flags and secret redaction.
- [x] 2.2 Wire harness adapters to the canonical event stream: forward `output` deltas live from the existing collector, add reasoning events and map `claude-code` partial messages (`--include-partial-messages`, `stream_event` `text_delta`/`thinking_delta`), `pi` and `acp` thought chunks when displayable, while keeping `codex exec` final-only and `omp` hidden reasoning hidden with accurate capability flags. Verify adapter tests and fixtures cover partial text, reasoning gating, non-streaming harnesses and any adapted-file provenance notices.
- [x] 2.3 Request streaming and pass an event observer from the model tool loop, and forward live harness events from harness execution, using a new segment for each provider call, retry, fallback, tool-loop continuation and structured repair. Verify tests that streamed assistant text equals the terminal result text on success, segment resets discard earlier content, structured/tool-loop paths reconcile, and providers without streaming produce unchanged final-only results.

## 3. Daemon task content stream

- [x] 3.1 Implement the bounded per-task content buffer and coalescer (leading plus trailing window around 60 ms, snapshot with monotonic sequence, segment reset, byte/event bounds, drop marker, redaction, release on terminal/cancel/shutdown) and feed it from provider and harness events. Verify unit tests for live ordering, late-subscriber snapshot, missed-update recovery, new-attempt reset, backpressure, redaction, no task-record/log persistence and state release.
- [x] 3.2 Expose `llm.taskContent` through the runtime sync delivery path with task-owner/local-administrator authorization derived from the connection identity, subscription release on terminal status, cancellation, disconnect and shutdown, and non-blocking behavior for slow subscribers. Verify daemon runtime integration tests for owner observation, non-owner refusal, catch-up after a gap, terminal/cancel release, disconnect cleanup and concurrent task execution.
- [x] 3.3 Enforce terminal reconciliation and privacy in gateway and task execution: the terminal `TaskResult.text` matches the final segment's accumulated assistant text, reasoning never enters the result, task record, outcome events or logs, and queued or late updates after terminal status are ignored. Verify gateway/task-store tests plus the existing metadata-only event tests to prove the outcome contract is unchanged.

## 4. Client bindings and shell state

- [x] 4.1 Add the client task-content stream binding and reducer over the existing sync stream seam: snapshot plus ordered deltas, cursor gap catch-up and epoch reset, duplicate/late frame ignore, segment reset, terminal replacement with the task result, and final-only fallback when streaming is unavailable. Verify client unit tests with a fake transport, malformed frames, gap recovery and non-persisted live partition.
- [x] 4.2 Extend the workspace-source send contract with an optional streamed-turn observer and teach the daemon chat source to open, map and release the task-content stream per active turn, preserving idempotency, deadlines, Stop cancellation and terminal reply resolution. Verify source tests for streamed text/reasoning, Stop partial marker, late updates ignored, poll fallback and existing safe failure mapping.
- [x] 4.3 Implement the streaming assistant turn in the shell model: stable message id, frame-batched MobX updates, reasoning block state, clearance of unconfirmed partials on failure, stopped partials excluded from later history, completed reply replacement and draft/retry behavior. Verify shell tests for first content before completion, update ordering, duplicate/late ignore, Stop before/after content, failure cleanup, session switching and history contents excluding reasoning and stopped partials.

## 5. Shared UI and documentation

- [ ] 5.1 Add shared disclosure/reasoning primitives in `packages/ui` and render the reasoning block inside the assistant turn using `SessionWorkspace`/`TranscriptMessage`, `Text` variants, `Inline`/`Stack` layout primitives and semantic tokens (`foreground`, `foregroundMuted`, `border`, `surface1`, `accent`). Verify unit and browser tests for the "Thinking"/"Reasoning" states, expand/collapse by keyboard, pointer and touch, at least 44-unit touch targets, compact and wide layouts, screen-reader expanded/status state, no empty block without reasoning, and reasoning excluded from copied text.
- [ ] 5.2 Implement streaming assistant presentation: frame-batched updates, optional pacing of real deltas with whole first sight and snap on completion, reduced-motion and no-rAF whole rendering, near-bottom-only follow, anchored disclosure toggling, memoized history rows and copy actions only when complete or stopped. Verify browser tests with a deterministic bursty fake stream for no fabricated text before arrival, stable scroll anchor, reduced motion and long-reply responsiveness.
- [ ] 5.3 Update `docs/design.md` with streaming replies, reasoning rows, capability-dependent fallback and verification limits, and record any adapted T3 Code/Paseo files and headers in `THIRD_PARTY_NOTICES.md`. Verify Prettier formatting and that the documented behavior matches the implemented surface.

## 6. Integrated verification

- [ ] 6.1 Add browser acceptance against an isolated local daemon and deterministic fake streaming provider covering incremental text, collapsible reasoning, final-only fallback, gap recovery and duplicate suppression, Stop partial marker and history exclusion, failure partial cleanup and secret redaction, with no external model requests.
- [ ] 6.2 Smoke the real local `omp` provider for streamed text and hidden-reasoning behavior, plus a real streaming model API provider when credentials are available; record native keyboard, touch and screen-reader evidence as unverified where no native target exists.
- [ ] 6.3 Run `openspec validate add-streaming-chat-replies --strict` and `pnpm run ci`; record results and any pre-existing failures separately.

## Workflow follow-up

- Archive the change after review and verification are complete.
