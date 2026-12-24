/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Reducer tests: immutable snapshot/delta/live folding, replay safety, identity, compare, meta.

import { describe, expect, test } from 'vitest';
import { createCollectionReducer } from './collection-reducer.js';
import type { SyncResponseMeta } from '@ophinion/protocol/sync/descriptor';
import { TestItems, type TestItem } from './test-utils/fake-host.js';

const meta = (headSyncId: number): SyncResponseMeta => ({
  mode: 'snapshot',
  epoch: 'e1',
  headSyncId,
});

const reducer = createCollectionReducer<TestItem, { count: number } | null>(TestItems);

describe('collection reducer', () => {
  test('folds snapshot, delta and live in compare order and keeps metadata', () => {
    const base = reducer.applySnapshot(
      {
        items: [
          { syncId: 1, value: { id: 'b' } },
          { syncId: 2, value: { id: 'a' } },
        ],
        meta: { count: 2 },
      },
      meta(2),
    );
    expect(base.items.map((item) => item.id)).toEqual(['a', 'b']);
    expect(base.byId.get('a')).toEqual({ id: 'a' });
    expect(base.meta).toEqual({ count: 2 });

    const delta = reducer.applyDelta(
      base,
      {
        upserts: [{ syncId: 3, value: { id: 'c' } }],
        removals: [{ id: 'a', syncId: 4 }],
        meta: { count: 3 },
      },
      { ...meta(4), mode: 'changes' },
    );
    expect(delta.items.map((item) => item.id)).toEqual(['b', 'c']);
    expect(delta.meta).toEqual({ count: 3 });
    expect(delta.byId.has('a')).toBe(false);
    expect(base.byId.has('a')).toBe(true);

    const live = reducer.applyLive(
      delta,
      { upserts: [{ syncId: 5, value: { id: 'd' } }], removals: [] },
      { ...meta(5), epoch: 'e1', prevSyncId: 4, syncId: 5, event: { upserts: [], removals: [] } },
    );
    expect(live.items.map((item) => item.id)).toEqual(['b', 'c', 'd']);
  });

  test('ignores stale or duplicate sync ids per item and keeps unchanged identity', () => {
    const state = reducer.applySnapshot(
      { items: [{ syncId: 10, value: { id: 'a', text: 'fresh' } }], meta: null },
      meta(10),
    );
    const replayed = reducer.applyDelta(
      state,
      {
        upserts: [
          { syncId: 8, value: { id: 'a', text: 'old' } },
          { syncId: 10, value: { id: 'a', text: 'dup' } },
        ],
        removals: [],
      },
      { ...meta(10), mode: 'changes' },
    );
    expect(replayed).toBe(state);
    const replayedRemoval = reducer.applyDelta(
      state,
      { upserts: [], removals: [{ id: 'a', syncId: 9 }] },
      { ...meta(10), mode: 'changes' },
    );
    expect(replayedRemoval).toBe(state);
    const newer = reducer.applyDelta(
      state,
      { upserts: [{ syncId: 11, value: { id: 'a', text: 'newer' } }], removals: [] },
      { ...meta(11), mode: 'changes' },
    );
    expect(newer.byId.get('a')?.text).toBe('newer');
    const metaOnly = reducer.applyDelta(
      state,
      { upserts: [], removals: [], meta: { count: 1 } },
      { ...meta(10), mode: 'changes' },
    );
    expect(metaOnly).not.toBe(state);
    expect(metaOnly.meta).toEqual({ count: 1 });
  });

  test('handles missing version side table for a state object', () => {
    const foreign = { items: [{ id: 'x' }], byId: new Map([['x', { id: 'x' }]]), meta: null };
    const applied = reducer.applyDelta(
      foreign as never,
      { upserts: [{ syncId: 1, value: { id: 'y' } }], removals: [] },
      { ...meta(1), mode: 'changes' },
    );
    expect(applied.items.map((item) => item.id)).toEqual(['x', 'y']);
  });
});
