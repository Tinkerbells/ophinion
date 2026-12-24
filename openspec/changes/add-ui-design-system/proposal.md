# Proposal

## Why

The Expo app and UI package contain only manifests. The first screen needs to establish how learners read, edit and confirm changes on a phone or desktop using shared controls, as required by the core [UI direction](../../../docs/direction.md#ui-direction).

## What Changes

- Give core and future plugin authors one public set of layout, typography, action, field, selection, feedback and dialog primitives. Adapt the relevant Paseo contracts, not its application shell.
- Provide light, dark and runtime themes, readable contrast and a single policy for compact layouts, pointer density, touch targets, safe areas and keyboard avoidance.
- Make keyboard navigation, focus restoration and nested dismissal consistent across centered dialogs and bottom sheets.
- Ship a runnable Expo reference surface for reading preferences. A user can select appearance, adjust the reading sample, preview the result and cancel or apply changes locally. A StoryLite component catalog outside the production app exercises the same controls in isolation, including pending and rejected feedback.
- Check the shared rules with lint, contrast tests, interaction tests and a platform verification matrix.

Out of scope: learner records or grading, journal writes, durable preference sync, network calls, LLM or chat features, client plugin loading, a plugin slot API, a separate desktop renderer, desktop packaging and a general-purpose component catalog beyond the controls used here. The reference screen works without a daemon or plugin. It does not claim that a preference has been saved across launches.

## Capabilities

### New Capabilities

- `shared-interface`: appearance, semantic controls, adaptable navigation and accessible focused tasks across input modes and viewports.

### Modified Capabilities

None. No changes to the sync or plugin contracts.

## Impact

`packages/ui` becomes a shared client library; `apps/app` becomes its first Expo consumer on web, iOS and Android. A desktop wrapper can consume the web build. The workspace gains UI dependencies, TSX checks, styling configuration, browser tests, lint rules and attribution for adapted files. The daemon, SDK, protocol and client sync engine stay independent of the UI runtime.
