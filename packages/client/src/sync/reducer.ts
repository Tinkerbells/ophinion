/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { SyncResponseMeta, SyncUpdatePayload } from '@ophinion/protocol/sync/descriptor';

/**
 * Folds a resource's wire shapes into the state callers read. Every method returns a new state, or
 * the same state when nothing changed, and never mutates its input.
 */
export interface SyncReducer<TSnapshot, TDelta, TLive, TState> {
  applySnapshot(snapshot: TSnapshot, meta: SyncResponseMeta): TState;
  applyDelta(state: TState, delta: TDelta, meta: SyncResponseMeta): TState;
  applyLive(state: TState, event: TLive, frame: SyncUpdatePayload<TLive>): TState;
  /** Prepends a `before` page. Resources without backward paging omit it. */
  applyOlderPage?(state: TState, page: TSnapshot, meta: SyncResponseMeta): TState;
}
