# Design

## Context

The shell has chat, Reading and Models but no live learning connection. The daemon already publishes a graph and an ordered plan. Its concept descriptions can serve as optional references; there is no question bank or automated grading contract.

## Goals / Non-Goals

**Goals:** Complete a manual recall loop from an empty or existing local store. Keep chat usable while disconnected. Use the same screens and controls across Expo targets.

**Non-Goals:** Chat transport, credential persistence, generated exercises, grading, graph administration, offline replay across app restarts and new scheduling policy.

## Decisions

- Add a Practice destination and route to AppShell, not a synthetic chat session. Use ShellTopBar, Pane, Stack, Field, PressRow, Text, Button and StatusBadge with surface0, foreground, foregroundMuted and accent tokens. Use the shared compact layout and density providers; keep actions reachable with large text and keyboard input. Announce errors and put focus on the new step heading.
- Scope a MobX connection owner to the app and a view model to Practice. Lazily open WebSocketSyncHost, one SyncedStoreRegistry and LearningClient after explicit connection. Accept only a loopback WebSocket endpoint or an explicitly trusted secure endpoint; reject embedded credentials, query strings and fragments. Use a masked field, clear it after handoff and never log, persist or put the token into a URL. Respect daemon origin policy. Tear down prior stores, subscriptions, transactions and host on disconnect or disposal. Ignore late callbacks from replaced connections.
- Subscribe to openLearningStores and distinguish loading, disconnected, failed and confirmed empty snapshots. Use the plan's position and reason, joining the graph by concept ID. Refresh on entry and explicit request. Do not derive eligibility or due dates from local time. For initial creation use upsertConcept with a fresh stable ID and the default topic; retain that identity through uncertain delivery.
- Model recall, review, pending, confirmed and refused explicitly. Pin the ID and keep drafts independent of chat. Reveal the optional description on request. Submit recordAttempt once with recall mode, selfExplanation, outcome and a practice session ID. Let the daemon assign time. Disable duplicate actions synchronously. Forward connection transitions to the existing transaction client; do not create a second transaction on uncertain delivery.
- Wait for acceptance plus fresh graph and plan reads before offering the next item. A projection refresh failure retries reads only. If eligibility changes before a save, preserve the draft and require a return to the plan. If a submission is pending, resolve that transaction first. Allow finishing even if the same item remains due.

## Risks / Trade-offs

- Web origin restrictions and native loopback addressing differ. Document explicit pairing and supported endpoints; never relax the origin allowlist or copy a development token into a build.
- The app currently has no dependency on the client package. Build its public subpaths before Expo export and verify Metro resolves them on all targets without daemon or Node-only imports.
- A process exit loses unsent text. After restart rely on recovered daemon state rather than attempting an unverified second write.
