/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type {
  SyncCollectionDelta,
  SyncCollectionDescriptor,
  SyncCollectionSnapshot,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncReducer } from './reducer.js';

/** A synced collection as callers read it. `items` follows the resource's `compare`. */
export interface CollectionState<TItem, TMeta> {
  readonly items: readonly TItem[];
  readonly byId: ReadonlyMap<string, TItem>;
  readonly meta: TMeta;
}

export type CollectionReducer<TItem, TMeta> = SyncReducer<
  SyncCollectionSnapshot<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  CollectionState<TItem, TMeta>
>;

/**
 * Folds collection snapshots and deltas into `CollectionState`. A change older than the one already
 * applied to an item is ignored, so replays and overlapping catch-up pages are harmless.
 */
export function createCollectionReducer<TItem, TMeta>(
  resource: SyncCollectionDescriptor<string, never, TItem, TMeta>,
): CollectionReducer<TItem, TMeta> {
  // The sync id of the last change applied to each id, removals included. Private to the reducer
  // so `CollectionState` stays plain data; keyed by state identity so it is collected with it.
  const versions = new WeakMap<CollectionState<TItem, TMeta>, ReadonlyMap<string, number>>();

  const build = (
    byId: Map<string, TItem>,
    syncIdById: Map<string, number>,
    meta: TMeta,
  ): CollectionState<TItem, TMeta> => {
    const items = Array.from(byId.values());
    if (resource.compare) items.sort(resource.compare);
    const state: CollectionState<TItem, TMeta> = { items, byId, meta };
    versions.set(state, syncIdById);
    return state;
  };

  const applyChanges = (
    state: CollectionState<TItem, TMeta>,
    delta: SyncCollectionDelta<TItem, TMeta>,
  ): CollectionState<TItem, TMeta> => {
    const byId = new Map(state.byId);
    const syncIdById = new Map(versions.get(state));
    let changed = false;
    let versionsChanged = false;
    const isNewer = (id: string, syncId: number) => {
      const known = syncIdById.get(id);
      return known === undefined || syncId > known;
    };
    for (const removal of delta.removals) {
      if (!isNewer(removal.id, removal.syncId)) continue;
      syncIdById.set(removal.id, removal.syncId);
      versionsChanged = true;
      changed = byId.delete(removal.id) || changed;
    }
    for (const { syncId, value } of delta.upserts) {
      const id = resource.itemId(value);
      if (!isNewer(id, syncId)) continue;
      syncIdById.set(id, syncId);
      versionsChanged = true;
      if (byId.get(id) !== value) {
        byId.set(id, value);
        changed = true;
      }
    }
    const meta = delta.meta === undefined ? state.meta : delta.meta;
    if (!changed && meta === state.meta) {
      // A tombstone or replacement of an unchanged value still advances the id watermark.
      if (versionsChanged) versions.set(state, syncIdById);
      return state;
    }
    return build(byId, syncIdById, meta);
  };

  return {
    applySnapshot: (snapshot) =>
      build(
        new Map(snapshot.items.map(({ value }) => [resource.itemId(value), value])),
        new Map(snapshot.items.map(({ syncId, value }) => [resource.itemId(value), syncId])),
        snapshot.meta,
      ),
    applyDelta: (state, delta) => applyChanges(state, delta),
    applyLive: (state, event) => applyChanges(state, event),
  };
}
