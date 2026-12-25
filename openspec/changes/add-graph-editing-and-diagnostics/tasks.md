# Tasks

## 1. Shared learning connection

- [ ] 1.1 Extract the shared learning connection provider and connection panel; migrate Practice to consume it while preserving memory-only credentials, disposal and pending-write refusal. Verify existing Practice connection/model tests and provider cleanup tests pass.
- [ ] 1.2 Extend the connection write surface with concept update, prerequisite update and removal using the existing transaction client and refused/uncertain classification. Verify unit tests cover accepted, refused, uncertain and pending-disconnect behavior without token leakage.

## 2. Graph editing destination

- [ ] 2.1 Implement `GraphModel` with grouped/filtered confirmed graph state, stable create identity, editing, prerequisite selection, confirmation removal and refresh/reconciliation. Verify unit tests cover empty/loading/failed states, refused saves, uncertain writes, cycles, dependents, live updates and preserving unsaved drafts.
- [ ] 2.2 Implement `GraphScreen`, `/graph` route and sidebar destination using shared UI primitives, semantic tokens and compact/wide density; verify create, edit, prerequisites, removal confirmation, focus transfer and accessible validation in unit/browser checks.
- [ ] 2.3 Document Graph editing and shared connection behavior in `docs/design.md`; verify Prettier and typecheck.

## 3. Placement diagnostics destination

- [ ] 3.1 Implement `PlacementModel` with concept selection, optional reference reveal and explanation, required self-assessment, one diagnostic attempt per submission and confirmed-result actions. Verify unit tests cover success, partial/incorrect, missing assessment, refusal, lost acknowledgement, removed concept and no automatic resubmission.
- [ ] 3.2 Implement `PlacementScreen`, `/placement` route and sidebar destination using shared UI primitives, semantic tokens and compact/wide density; verify mastery display, reveal, validation, focus transfer and result actions.
- [ ] 3.3 Document Placement behavior in `docs/design.md`; verify Prettier and typecheck.

## 4. Integrated acceptance

- [ ] 4.1 Add browser acceptance against an isolated loopback daemon covering graph CRUD, prerequisite cycle/dependent rejections, placement mastery outcomes, duplicate/lost acknowledgement handling and shared connection across destinations. Verify targeted Playwright projects pass with no external requests.
- [ ] 4.2 Verify compact and wide layouts, pointer and touch sizing, keyboard-only navigation, long text and live appearance changes for Graph and Placement; export web/native bundles and record native keyboard/screen-reader evidence separately as unverified where no native target exists.
- [ ] 4.3 Run `openspec validate add-graph-editing-and-diagnostics --strict` and `pnpm run ci`; record results.

## Workflow follow-up

- Archive the change after review and verification.
