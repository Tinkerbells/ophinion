# Design

## Context

LlmGateway checks spend at submission, attempt and fallback. The model loop rounds zero output up to one; repair estimates only the new prompt. Terminal-only charging misses intermediate visibility. TaskEventBuffer.close releases listeners, including queued ones when history is evicted. The default composition supplies no log sink.

## Goals / Non-Goals

**Goals:** Enforce limits at dispatch and keep bounded observations reliable.

**Non-Goals:** No hard ceiling for simultaneous calls already in flight or provider-internal harness turns.

## Decisions

1. Centralize admission immediately before each external dispatch. Check cancellation, deadline, complete messages, remaining output and current period. Never clamp zero to one. Preserve budget errors through structured validation. Count only incremental reports, not cumulative totals on each turn.

2. Persist daily usage deltas keyed by task, attempt and call alongside durable usage updates. Serialize settlement and admission, fail closed on uncertain persistence and reconstruct the current local day before dispatch. Preserve unknown counts independently of known costs. Keep daily totals independent of completed task pruning; retire deduplication keys only after replay is impossible.

3. Separate live subscription ownership from history eviction. Bound subscriptions explicitly at admission, release on unsubscribe or terminal delivery and retire lastStatus alongside retained task state. Avoid pinning entire histories.

4. Connect the standard runtime to the existing safe structured logger with a bounded local sink. Include task outcome and queue health transitions, never payloads. Isolate sink failures without recursive logging.

## Risks / Trade-offs

Migration → snapshot first, seed once from retained usage and mark any incomplete period instead of inventing costs. Restore the matching prior store and binary on rollback.
