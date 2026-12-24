# Proposal

## Why

Ophinion has a working daemon runtime, sync engine, plugin host, UI shell/design system and LLM gateway, but no learning core: there is no append-only evidence journal, concept graph, mastery model, spaced repetition schedule or daily plan. `docs/direction.md` defines the product invariant as `goal → concept graph with prerequisites → diagnostics → session → recorded evidence → spaced repetition → frontier recalculation`, and `docs/system-design.md` says the journal is the source of truth while mastery, queue, plan and statistics are derived and recomputable. Without this core, plugins have nothing durable to propose changes to and the client has only settings slices to display.

## What Changes

- Add an append-only learning journal in the daemon:
  - accepted graph edits, diagnostics and learning attempts append immutable events with monotonic journal sequence and timestamp;
  - derived state is rebuilt from the journal, with an optional atomic snapshot plus journal tail and explicit schema-version checks;
  - incomplete trailing writes from a crash are ignored, corrupted committed data or newer schema versions fail startup instead of being guessed.
- Add the concept graph and manual editing commands:
  - create/update concepts with title, optional description and topic;
  - set prerequisites with reference and directed-cycle validation;
  - remove concepts only when no other concept depends on them;
  - graph and prerequisite edits go through daemon transactions and publish synced projections.
- Add diagnostics and learning evidence:
  - record diagnostic, recall, explain and code-reading attempts with correct/partial/incorrect outcomes, optional session id and bounded self-explanation;
  - diagnostics remove already-known concepts from the learning queue, while partial/incorrect outcomes enter re-explanation and prerequisite checks instead of extending intervals.
- Add deterministic mastery, spaced repetition and daily plan derivation:
  - mastery states distinguish unseen, learning, reviewing and mastered;
  - review stages and intervals are derived from attempt outcomes; success advances intervals, partial/incorrect resets to re-explanation, and diagnostic success grants mastery;
  - frontier concepts unlock only when all prerequisites are mastered;
  - the daily plan prioritizes re-explanation, due reviews and new frontier concepts, interleaves topics, includes prerequisite-check information and is bounded.
- Expose learning state through the existing sync contract:
  - `learning.graph` collection with concepts, prerequisites and derived mastery/schedule;
  - `learning.plan` collection with current plan items and generated-at metadata;
  - `learning.graph` and `learning.attempts` transactions registered through the daemon runtime, with live updates and structured domain rejections.
- Add typed protocol descriptors/schemas and a thin client helper to open learning stores and submit graph/attempt transactions through the existing `SyncTransactionClient`/`SyncedStoreRegistry`; models stay MobX-observable via the existing adapter.

Out of scope:

- Goals, materials/textbook/document/web ingestion, extraction and vector search.
- LLM-generated concepts, questions, grading, re-explanation content or session orchestration; plugins will propose those later.
- Session UI screens, transcript/composer learning workflow, statistics dashboards, and plugin exercise/session types.
- Code execution, editors, runners and sandboxes.
- Durable cross-restart transaction-outcome contracts and sync-transaction hardening owned by separate changes; learning core relies on the existing runtime transaction boundary and append-only journal.
- Learning-domain snapshots before schema migrations or backup export UX; this change validates schema versions and writes the v1 snapshot format only.
