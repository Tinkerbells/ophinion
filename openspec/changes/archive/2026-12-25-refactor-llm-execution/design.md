# Design

## Context

LlmGateway owns queue integration, tool loops, cancellation, process tracking and workspace teardown. Provider adapters and retry policy already exist.

## Goals / Non-Goals

**Goals:** Make ownership explicit while retaining the gateway facade.

**Non-Goals:** No new service, wire fields or retry policy.

## Decisions

1. Extract TaskExecution as the sole per-attempt owner of cancellation, deadline timers, usage and cleanup. Pass existing dependencies rather than copying gateway state or introducing a container.

2. Move model iterations, structured output and tool messages into ModelToolLoop. Move process supervision, endpoint lifetime and workspace teardown into HarnessExecution. Both report through the attempt owner; preserve permission decisions, budget accounting and event order.

3. Keep routing, submission, projections and shutdown coordination on LlmGateway. Extract one path at a time behind current exports; revert individual extractions if characterization diverges.

## Risks / Trade-offs

Late callbacks → scope resources to the attempt, clean once, and verify termination escalation remains active until child exit.
