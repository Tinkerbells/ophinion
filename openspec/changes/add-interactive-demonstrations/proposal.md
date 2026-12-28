# Proposal

## Why

Some explanations need a custom simulation beyond the native widget catalog. The [v1 scope amendment](../../../docs/direction.md#v1-scope) permits an optional illustration without exposing the learning environment to generated code.

## What Changes

- Let the tutor offer an inline, explicitly launched demonstration with an equivalent static explanation.
- Isolate generated content, bound its lifetime and communications, and fail closed on unsupported clients.
- Keep demonstration controls separate from answers, graph changes and learning evidence.

## Capabilities

### New Capabilities

- `interactive-demonstrations`: presentation, isolation, lifecycle and alternatives for generated illustrations.

### Modified Capabilities

None.

## Impact

Uses add-generative-learning-ui and the access checks of add-learning-context. Affects client hosts, artifact storage and narrow tutor permissions. No exercise runner, general sandbox service, video, autonomous launch, execution in the daemon or plugin trust changes.
