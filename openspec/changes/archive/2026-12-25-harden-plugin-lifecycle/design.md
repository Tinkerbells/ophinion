# Design

## Context

PluginHost already serializes operations per plugin. PluginRuntime bounds activation using a race and disposes late results; PluginServerContext lacks cooperative cancellation.

## Goals / Non-Goals

**Goals:** Notify work owned by one activation as soon as it retires.

**Non-Goals:** No change to the trusted plugin model, timeouts or per-plugin queue order.

## Decisions

1. Expose a read-only AbortSignal on PluginServerContext, backed by a fresh controller on each activation. Mark the context stopped and withdraw contributions before aborting, then invoke cleanup. This keeps callbacks from adding new contributions while retiring.

2. Use the same retirement path for failure, timeout, disable, reload, removal and close. Retain the existing late-result cleanup and bounded reporter. Do not wait for acknowledgement of cancellation.

3. Preserve the activate signature and test existing plugins that ignore the signal. Update SDK fixtures and document host-version compatibility for plugins relying on notification.

## Risks / Trade-offs

Uncooperative code can continue → keep deadlines and late cleanup. A delayed cleanup must never target a replacement activation.
