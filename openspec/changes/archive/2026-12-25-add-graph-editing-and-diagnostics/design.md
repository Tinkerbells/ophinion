# Design

## Context

Practice already owns a session-only `PracticeConnection` over `WebSocketSyncHost`, `SyncedStoreRegistry`, `openLearningStores` and `LearningClient`; its confirmed graph and plan are MobX observable. The daemon already validates `upsertConcept`, `setPrerequisites`, `removeConcept` and `recordAttempt` intents, including cycles, dependents and diagnostic mastery. No protocol or journal change is needed.

## Goals / Non-Goals

**Goals:** Reuse one explicit learning connection across Practice, Graph and Placement; add provider-free graph administration and diagnostic placement with the existing design system and interaction patterns.

**Non-Goals:** New daemon operations, generated questions, bulk import, undo history, offline queue or credential persistence.

## Decisions

- **Shared connection owner.** Move connection ownership into a small provider (`apps/app/src/learning/connection-provider.tsx`) that creates one `PracticeConnection`, exposes it through context, and disposes it once. `PracticeProvider` consumes that connection and only owns `PracticeModel`; Graph and Placement models also receive the shared connection. Extract the masked connection form into `apps/app/src/learning/connection-panel.tsx` so all three destinations present the same safe fields and states. Alternative: one socket per destination — rejected because switching destinations would reconnect and lose pending-write coordination.
- **Connection write surface.** Extend `PracticeConnection` with `updateConcept`, `setPrerequisites` and `removeConcept` over `LearningClient`. Keep one pending-write counter, the existing `PracticeWriteError` `refused`/`uncertain` classification, token redaction and refresh-after-write behavior. Alternatives: expose the raw client to screens — rejected because it would duplicate lifecycle and redaction rules.
- **Graph destination.** Add `/graph` and a sidebar destination sharing `ShellFrame`. `GraphScreen` uses `Pane`, `ShellTopBar`, `Stack`, `Section`, `Field`, `SearchField`, `PressRow`, `Checkbox`, `StatusBadge`, `Alert`, `Button`, `AdaptiveModalSheet`, `EmptyState`, `LoadingState` and `Text`. Use semantic tokens (`surface0`, `surface1`, `foreground`, `foregroundMuted`, `accent`, `danger`) and `LayoutProvider` density; compact targets are at least 44 units, wide pointer controls use 28/32 units. Group concepts by topic, filter with search, and keep create/edit forms in controlled state. New concepts get a stable identifier retained across uncertain/refused writes. Editing never changes the identifier. Prerequisite selection lists other concepts (checkbox rows with search) to avoid self-links; daemon validation remains authoritative for cycles and missing links. Removal uses `AdaptiveModalSheet` confirmation and lists known dependents. On live graph changes, update the list without overwriting an open draft; if the edited concept disappears, show an unavailable state and preserve the draft. After acceptance or uncertain writes, refresh graph and plan and reconcile from authoritative state rather than resubmitting.
- **Placement destination.** Add `/placement` and a sidebar destination. `PlacementModel` mirrors the recall state machine from `PracticeModel`: list/diagnose/pending/confirmed/refused/uncertain, pinned concept id, optional explanation with `LEARNING_SELF_EXPLANATION_MAX_LENGTH`, optional reference reveal, explicit outcome required, one diagnostic `recordAttempt` with a placement session id, and refresh of graph and plan after acceptance. `PlacementScreen` uses the same primitives and tokens, shows mastery and topic, and offers Diagnose another / Back to concepts after confirmation. No automatic advancement.
- **Error mapping.** Map structured rejections to stable user-facing messages: cycles and dependent-link conflicts explain the correction; missing concepts explain refresh; unauthorized/unsupported remain fatal connection errors. Never render exception text, stack details or tokens. Use text plus a non-color status marker (`StatusBadge`, `Alert`) for every state.
- **Documentation and verification.** Extend `docs/design.md` with Graph and Placement behavior and shared connection rules. Add model tests for write state machines and browser acceptance against a real loopback daemon, covering compact and wide layouts, pointer/touch sizing, keyboard-only flows, long text and live appearance changes.

## Risks / Trade-offs

- Shared connection refactor can regress Practice lifecycle → keep existing Practice model/connection tests as the regression gate and preserve disposal idempotence.
- Prerequisite picker over up to 1024 concepts can be long → search filter and bounded scrollable list; keep selection stable across filtering.
- Uncertain writes can leave local state ambiguous → never auto-resubmit; refresh and reconcile authoritative graph before re-enabling writes.
- Native keyboard and screen-reader behavior remains unverified on this Linux host → record bundle export and browser evidence separately and leave native checks explicitly unverified.
