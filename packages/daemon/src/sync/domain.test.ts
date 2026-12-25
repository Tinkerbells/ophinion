/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test } from 'vitest';
import { SyncSequencer } from './sequencer.js';
import { VersionedCollection } from './versioned-collection.js';
import { createMemoryCollectionBackend, type CollectionSourceState } from './memory-collection.js';
import { TestItems, type TestItem } from './test-fixtures.js';

const item = (id: string, label = id): TestItem => ({ id, label });

function setup(items: TestItem[] = []) {
  const sequencer = new SyncSequencer();
  let source: CollectionSourceState<TestItem, { total: number }> = {
    items,
    meta: { total: items.length },
  };
  const backend = createMemoryCollectionBackend({
    resource: TestItems,
    sequencer,
    read: async () => ({ items: [...source.items], meta: { ...source.meta } }),
  });
  return {
    sequencer,
    backend,
    setSource: (next: TestItem[]) => {
      source = { items: next, meta: { total: next.length } };
    },
  };
}

describe('SyncSequencer', () => {
  test('allocates non-negative monotonic ids and can resume from a high-water mark', () => {
    const sequencer = new SyncSequencer();
    expect(sequencer.current()).toBe(0);
    expect(sequencer.next()).toBe(1);
    expect(sequencer.next()).toBe(2);
    expect(sequencer.current()).toBe(2);
    expect(new SyncSequencer(41).next()).toBe(42);
    expect(() => new SyncSequencer(-1)).toThrow(RangeError);
    expect(() => new SyncSequencer(Number.MAX_SAFE_INTEGER).next()).toThrow(RangeError);
  });

  test('advanceTo restores durable positions monotonically and rejects invalid values', () => {
    const sequencer = new SyncSequencer();
    sequencer.advanceTo(10);
    expect(sequencer.current()).toBe(10);
    sequencer.advanceTo(4);
    expect(sequencer.current()).toBe(10);
    expect(sequencer.next()).toBe(11);
    expect(() => sequencer.advanceTo(-1)).toThrow(RangeError);
    expect(() => sequencer.advanceTo(1.5)).toThrow(RangeError);
  });
});

describe('VersionedCollection', () => {
  test('shares global ids and returns only each entry latest value after a cursor', () => {
    const sequencer = new SyncSequencer();
    const collection = new VersionedCollection<TestItem>({
      getId: (value) => value.id,
      allocateSyncId: () => sequencer.next(),
    });
    collection.replace(item('one', 'first'));
    const cursor = sequencer.current();
    collection.replace(item('one', 'second'));
    collection.replace(item('one', 'latest'));
    collection.replace(item('two', 'other'));

    expect(collection.readAfter(cursor, sequencer.current())).toEqual({
      mode: 'changes',
      headSyncId: 4,
      values:
        [{ syncId: 3, value: item('one', 'latest') }].length === 1
          ? [
              { syncId: 3, value: item('one', 'latest') },
              { syncId: 4, value: item('two', 'other') },
            ]
          : [],
      removals: [],
    });
    expect(collection.sequenceFor('one')).toBe(3);
    expect(collection.sequenceFor('missing')).toBeNull();
  });

  test('unchanged and repeated writes consume no sync id', () => {
    const sequencer = new SyncSequencer();
    const collection = new VersionedCollection<TestItem>({
      getId: (value) => value.id,
      allocateSyncId: () => sequencer.next(),
    });
    expect(collection.replace(item('one', 'same'))).toEqual({
      kind: 'upsert',
      syncId: 1,
      value: item('one', 'same'),
    });
    expect(collection.replace(item('one', 'same'))).toBeNull();
    expect(collection.remove('one')).toEqual({ kind: 'remove', syncId: 2, id: 'one' });
    expect(collection.remove('one')).toBeNull();
    expect(collection.remove('never')).toBeNull();
    expect(sequencer.current()).toBe(2);
    expect(collection.replace(item('one', 'back'))?.syncId).toBe(3);
    expect(collection.readAfter(2, sequencer.current())).toEqual({
      mode: 'changes',
      headSyncId: 3,
      values: [{ syncId: 3, value: item('one', 'back') }],
      removals: [],
    });
  });

  test('replaceAllAt assigns one committed sync id and retries as a no-op', () => {
    const sequencer = new SyncSequencer();
    const collection = new VersionedCollection<TestItem>({
      getId: (value) => value.id,
      allocateSyncId: () => sequencer.next(),
    });
    collection.replace(item('a'), 3);
    expect(collection.replaceAllAt([item('a'), item('b')], 7)).toEqual({
      upserts: [{ syncId: 7, value: item('b') }],
      removals: [],
      headSyncId: 7,
    });
    expect(collection.replaceAllAt([item('a'), item('b')], 7)).toEqual({
      upserts: [],
      removals: [],
      headSyncId: 0,
    });
    expect(collection.replaceAllAt([item('b')], 8)).toEqual({
      upserts: [],
      removals: [{ id: 'a', syncId: 8 }],
      headSyncId: 8,
    });
    expect(sequencer.current()).toBe(0);
  });

  test('tombstones expire and old or future cursors get a snapshot', () => {
    const sequencer = new SyncSequencer();
    const collection = new VersionedCollection<TestItem>({
      getId: (value) => value.id,
      allocateSyncId: () => sequencer.next(),
      maxTombstones: 1,
    });
    collection.replace(item('one'));
    collection.replace(item('two'));
    collection.remove('one');
    collection.remove('two');
    expect(collection.readAfter(2, sequencer.current())).toEqual({
      mode: 'snapshot',
      reason: 'cursor_expired',
      headSyncId: 4,
      values: [],
      removals: [],
    });
    expect(collection.readAfter(4, 4)).toEqual({
      mode: 'changes',
      headSyncId: 4,
      values: [],
      removals: [],
    });
    expect(collection.readAfter(5, 4)).toMatchObject({
      mode: 'snapshot',
      reason: 'cursor_expired',
    });
    expect(collection.readSnapshot(4, 'no_cursor')).toEqual({
      mode: 'snapshot',
      reason: 'no_cursor',
      headSyncId: 4,
      values: [],
      removals: [],
    });
  });

  test('replaceAll reports only changed upserts and removals', () => {
    const sequencer = new SyncSequencer();
    const collection = new VersionedCollection<TestItem>({
      getId: (value) => value.id,
      allocateSyncId: () => sequencer.next(),
    });
    collection.replaceAll([item('a'), item('b')]);
    const changes = collection.replaceAll([item('a'), item('c')]);
    expect(changes.upserts).toEqual([{ syncId: 3, value: item('c') }]);
    expect(changes.removals).toEqual([{ id: 'b', syncId: 4 }]);
    expect(changes.headSyncId).toBe(4);
  });
});

describe('memory collection backend', () => {
  test('first read is a snapshot at the global head and publishes changes with global ids', async () => {
    const { backend, sequencer } = setup([item('a'), item('b')]);
    const frames: Array<{ syncId: number; event: { upserts: unknown[]; meta?: unknown } }> = [];
    backend.subscribe({ listId: 'l' }, (frame) => frames.push(frame));
    const initial = await backend.read({ listId: 'l' });
    expect(initial).toMatchObject({
      mode: 'snapshot',
      reason: 'no_cursor',
      headSyncId: sequencer.current(),
    });

    await backend.upsert({ listId: 'l' }, item('c'));
    await backend.upsert({ listId: 'l' }, item('c'));
    await backend.remove({ listId: 'l' }, 'a');
    await backend.setMeta({ listId: 'l' }, { total: 3 });
    expect(sequencer.current()).toBe(6);
    expect(frames.map((frame) => frame.syncId)).toEqual([4, 5, 6]);
    expect(frames.map((frame) => frame.event)).toEqual([
      { upserts: [{ syncId: 4, value: item('c') }], removals: [] },
      { upserts: [], removals: [{ id: 'a', syncId: 5 }] },
      { upserts: [], removals: [], meta: { total: 3 } },
    ]);
    await backend.setMeta({ listId: 'l' }, { total: 3 });
    await backend.upsert({ listId: 'l' }, item('c'));
    expect(sequencer.current()).toBe(6);

    const changes = await backend.read({ listId: 'l' }, { epoch: initial.epoch, afterSyncId: 5 });
    expect(changes).toMatchObject({
      mode: 'changes',
      delta: { upserts: [], removals: [], meta: { total: 3 } },
    });

    const atHead = await backend.read({ listId: 'l' }, { epoch: initial.epoch, afterSyncId: 6 });
    expect(atHead).toMatchObject({
      mode: 'changes',
      epoch: initial.epoch,
      headSyncId: 6,
      delta: { upserts: [], removals: [] },
    });
    const stale = await backend.read({ listId: 'l' }, { epoch: initial.epoch, afterSyncId: 4 });
    expect(stale).toMatchObject({
      mode: 'changes',
      headSyncId: 6,
      delta: { upserts: [], removals: [{ id: 'a', syncId: 5 }], meta: { total: 3 } },
    });
    const snapshot = await backend.read({ listId: 'l' });
    expect(snapshot).toMatchObject({
      mode: 'snapshot',
      headSyncId: 6,
      snapshot: {
        items: [
          { syncId: 2, value: item('b') },
          { syncId: 4, value: item('c') },
        ],
        meta: { total: 3 },
      },
    });
  });

  test('partitions consume distinct global ids and a cursor from another epoch resets', async () => {
    const sequencer = new SyncSequencer();
    const source = new Map<string, TestItem[]>([
      ['one', []],
      ['two', []],
    ]);
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async ({ listId }) => {
        const items = source.get(listId) ?? [];
        return { items: [...items], meta: { total: items.length } };
      },
    });
    await backend.read({ listId: 'one' });
    await backend.read({ listId: 'two' });
    await backend.upsert({ listId: 'one' }, item('a'));
    await backend.upsert({ listId: 'two' }, item('b'));
    expect(sequencer.current()).toBe(4);
    const one = await backend.read({ listId: 'one' });
    const two = await backend.read({ listId: 'two' });
    expect(one.headSyncId).toBe(4);
    expect(two.headSyncId).toBe(4);

    const crossEpoch = await backend.read(
      { listId: 'one' },
      { epoch: 'other', afterSyncId: one.headSyncId },
    );
    expect(crossEpoch).toMatchObject({ mode: 'snapshot', reason: 'epoch_changed' });
  });

  test('a subscribed partition re-reads once and an idle one marks dirty without I/O', async () => {
    let reads = 0;
    let source: TestItem[] = [item('a')];
    const sequencer = new SyncSequencer();
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer,
      read: async () => {
        reads += 1;
        return { items: [...source], meta: { total: source.length } };
      },
    });
    const frames: unknown[] = [];
    const detach = backend.subscribe({ listId: 'l' }, (frame) => frames.push(frame));
    const initial = await backend.read({ listId: 'l' });
    source = [item('a'), item('b')];
    expect(reads).toBe(1);
    await backend.notifyChanged({ listId: 'l' });
    await backend.flush({ listId: 'l' });
    expect(frames).toHaveLength(1);
    expect(reads).toBe(2);

    detach();
    source = [item('b')];
    await backend.notifyChanged({ listId: 'l' });
    expect(reads).toBe(2);
    const caughtUp = await backend.read({ listId: 'l' }, { epoch: initial.epoch, afterSyncId: 5 });
    expect(reads).toBe(3);
    expect(caughtUp).toMatchObject({
      mode: 'changes',
      delta: {
        upserts: [],
        removals: [{ id: 'a', syncId: 6 }],
      },
    });
  });

  test('a change during an unsubscribed read leaves the partition dirty', async () => {
    const items = [item('a')];
    let releaseRead: (() => void) | null = null;
    let blockNext = false;
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => {
        const snapshot = [...items];
        if (blockNext) {
          blockNext = false;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return { items: snapshot, meta: { total: snapshot.length } };
      },
    });
    const initial = await backend.read({ listId: 'l' });
    items.push(item('b'));
    await backend.notifyChanged({ listId: 'l' });
    blockNext = true;
    const inFlight = backend.read(
      { listId: 'l' },
      { epoch: initial.epoch, afterSyncId: initial.headSyncId },
    );
    await expect.poll(() => releaseRead !== null).toBe(true);
    items.push(item('c'));
    await backend.notifyChanged({ listId: 'l' });
    releaseRead!();
    const first = await inFlight;
    const second = await backend.read(
      { listId: 'l' },
      { epoch: first.epoch, afterSyncId: first.headSyncId },
    );
    const ids = (result: typeof first): string[] =>
      result.mode === 'changes'
        ? result.delta.upserts.map((entry) => entry.value.id)
        : result.snapshot.items.map((entry) => entry.value.id);
    expect([...ids(first), ...ids(second)]).toContain('c');
  });

  test('unknown partitions ignore changes and direct updates without a source read', async () => {
    let reads = 0;
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => {
        reads += 1;
        return { items: [], meta: { total: 0 } };
      },
    });
    await backend.notifyChanged({ listId: 'unknown' });
    await backend.upsert({ listId: 'unknown' }, item('a'));
    expect(reads).toBe(0);
  });

  test('bounded idle LRU evicts least recently used partitions and returns a new epoch', async () => {
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [], meta: { total: 0 } }),
      maxRetainedPartitions: 1,
    });
    const one = await backend.read({ listId: 'one' });
    await backend.read({ listId: 'two' });
    const back = await backend.read(
      { listId: 'one' },
      { epoch: one.epoch, afterSyncId: one.headSyncId },
    );
    expect(back).toMatchObject({ mode: 'snapshot', reason: 'epoch_changed' });
    expect(back.epoch).not.toBe(one.epoch);
  });

  test('evict waits for the last subscriber, then starts a new epoch', async () => {
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [], meta: { total: 0 } }),
    });
    const detach = backend.subscribe({ listId: 'l' }, () => {});
    const before = await backend.read({ listId: 'l' });
    backend.evict({ listId: 'l' });
    expect((await backend.read({ listId: 'l' })).epoch).toBe(before.epoch);
    detach();
    const after = await backend.read(
      { listId: 'l' },
      { epoch: before.epoch, afterSyncId: before.headSyncId },
    );
    expect(after).toMatchObject({ mode: 'snapshot', reason: 'epoch_changed' });
  });

  test('onActiveChange reports first subscriber and last one leaving', () => {
    const transitions: Array<[string, boolean]> = [];
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [], meta: { total: 0 } }),
      onActiveChange: (args, active) => transitions.push([TestItems.key(args), active]),
    });
    const first = backend.subscribe({ listId: 'l' }, () => {});
    const second = backend.subscribe({ listId: 'l' }, () => {});
    first();
    second();
    expect(transitions).toEqual([
      ['l', true],
      ['l', false],
    ]);
  });

  test('cursor older than the tombstone horizon gets cursor_expired', async () => {
    let items = [item('a'), item('b'), item('c')];
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [...items], meta: { total: items.length } }),
      maxTombstones: 1,
    });
    backend.subscribe({ listId: 'l' }, () => {});
    const initial = await backend.read({ listId: 'l' });
    items = [item('c')];
    await backend.remove({ listId: 'l' }, 'a');
    await backend.remove({ listId: 'l' }, 'b');
    const stale = await backend.read(
      { listId: 'l' },
      { epoch: initial.epoch, afterSyncId: initial.headSyncId },
    );
    expect(stale).toMatchObject({ mode: 'snapshot', reason: 'cursor_expired' });
  });

  test('a batch removal larger than the tombstone cap still publishes exact removals', async () => {
    const frames: Array<{ syncId: number; event: { upserts: unknown[]; removals: unknown[] } }> =
      [];
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [item('a'), item('b')], meta: { total: 2 } }),
      maxTombstones: 1,
    });
    backend.subscribe({ listId: 'l' }, (frame) => frames.push(frame));
    await backend.read({ listId: 'l' });
    await backend.replaceAll({ listId: 'l' }, { items: [], meta: { total: 0 } });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.syncId).toBe(6);
    expect(frames[0]?.event).toEqual({
      upserts: [],
      removals: [
        { id: 'a', syncId: 5 },
        { id: 'b', syncId: 6 },
      ],
      meta: { total: 0 },
    });
  });

  test('source errors propagate to readers and the change reporter', async () => {
    const reported: unknown[] = [];
    const failure = new Error('source down');
    let fail = false;
    const notify: { current: ((args: { listId: string }) => void) | null } = { current: null };
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => {
        if (fail) throw failure;
        return { items: [], meta: { total: 0 } };
      },
      onChange: (cb) => {
        notify.current = cb;
        return () => {
          notify.current = null;
        };
      },
      onError: (error) => reported.push(error),
    });
    backend.subscribe({ listId: 'l' }, () => {});
    await backend.read({ listId: 'l' });
    fail = true;
    notify.current?.({ listId: 'l' });
    await expect(backend.read({ listId: 'l' })).rejects.toBe(failure);
    await expect.poll(() => reported.length).toBe(1);
    expect(reported[0]).toBe(failure);
  });

  test('close detaches from the source and rejects later reads', async () => {
    let unsubscribed = 0;
    const backend = createMemoryCollectionBackend({
      resource: TestItems,
      sequencer: new SyncSequencer(),
      read: async () => ({ items: [], meta: { total: 0 } }),
      onChange: () => () => {
        unsubscribed += 1;
      },
    });
    backend.subscribe({ listId: 'l' }, () => {});
    await backend.read({ listId: 'l' });
    backend.close();
    expect(unsubscribed).toBe(1);
    await expect(backend.read({ listId: 'l' })).rejects.toThrow('closed');
  });
});
