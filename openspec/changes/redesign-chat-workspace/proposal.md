# Proposal

## Why

Learners primarily study through conversation, yet the initial workspace sends them to the sidebar before they can type. During a session the narrow transcript and full-width form separate the answer from the next question. This change implements [UI direction and Application shell](../../../docs/direction.md#ui-direction) around that learning loop.

## What Changes

- Adopt neutral light and dark defaults, distinct interface and reading typography, and consistent control states across the shared UI. Keep system and paper appearances.
- Follow the supplied Paseo desktop layout: compact header, collapsible history groups, persistent navigation, centered conversation and a single bottom composer. Keep compact overlays and the optional context pane.
- Allow drafting immediately without inventing saved history. Distinguish learner messages from explanations and swap Send for Stop in place.
- Keep configuration, retry and model selection available without turning the composer into a settings form.

Out of scope: open-session tabs and their lifecycle, new learning widgets, goal storage, daemon or model integration, coding tools and branding. Tabs and inline exercises are separate product changes, not decorative controls in this one.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `shared-interface`: neutral visual hierarchy and shared interaction states. Additive to the pending `add-ui-design-system` baseline; merge that baseline first.
- `workspace-shell`: chat-first entry, compact navigation, aligned conversation and integrated composer.

## Impact

Affects shared controls, themes, app shell and session routes, StoryLite, visual and browser checks, design documentation and third-party notices. Existing consumers including Reading and Models inherit the new defaults. No protocol, persistence or plugin contract change.
