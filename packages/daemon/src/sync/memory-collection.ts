/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { randomUUID } from 'node:crypto';
import type {
  SyncCollectionDelta,
  SyncCollectionDescriptor,
  SyncCollectionSnapshot,
  SyncCursor,
  SyncPageRequest,
  VersionedItem,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncBackend, SyncLiveFrame, SyncReadResult } from './handler.js';
import type { SyncSequencer } from './sequencer.js';
import { type CollectionRead, VersionedCollection } from './versioned-collection.js';

/** A partition's complete current state, as the source of truth reports it. */
export interface CollectionSourceState<TItem, TMeta> {
  items: readonly TItem[];
  meta: TMeta;
}

/** Explicit global position for a projection update; omitted means allocate a fresh id. */
export interface MemoryCollectionPublishOptions {
  syncId?: number;
}

export interface MemoryCollectionBackendOptions<TArgs, TItem, TMeta> {
  resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>;
  /** Daemon-global sync id allocator shared by every partition. */
  sequencer: SyncSequencer;
  /** Reads a partition from the source of truth. Called on first access and after `notifyChanged`. */
  read: (args: TArgs, cursor?: SyncCursor) => Promise<CollectionSourceState<TItem, TMeta>>;
  /** Registers for source changes; the backend calls `notifyChanged` for each one. */
  onChange?: (notify: (args: TArgs) => void) => () => void;
  /** Unsubscribed partitions kept for cheap `changes` catch-up. Default 128. */
  maxRetainedPartitions?: number;
  /** Removals remembered per partition before older cursors get a snapshot. Default 5,000. */
  maxTombstones?: number;
  /**
   * How the first load of a partition labels its entries. `allocate` (default) allocates fresh
   * global ids per entry; `current` labels them with the current committed position without
   * advancing the sequencer.
   */
  initialSyncIds?: 'allocate' | 'current';
  /** A partition gained its first subscriber (`true`) or lost its last one (`false`). */
  onActiveChange?: (args: TArgs, active: boolean) => void;
  /** A source change could not be applied. */
  onError?: (error: unknown, args: TArgs) => void;
}

export type MemoryCollectionBackend<TArgs, TItem, TMeta> = SyncBackend<
  TArgs,
  SyncCollectionSnapshot<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncPageRequest
> & {
  /** Projection update after a journal commit: applies a known change without reading the source. */
  upsert(args: TArgs, item: TItem): Promise<void>;
  /** Projection update after a journal commit. */
  remove(args: TArgs, id: string): Promise<void>;
  /** Projection update after a journal commit. Metadata shares the item sync-id space. */
  setMeta(args: TArgs, meta: TMeta): Promise<void>;
  /**
   * Projection rebuild from the source of truth; publishes only what changed. With `syncId`,
   * every changed entry carries that exact committed position instead of allocating new ids.
   */
  replaceAll(
    args: TArgs,
    state: CollectionSourceState<TItem, TMeta>,
    options?: MemoryCollectionPublishOptions,
  ): Promise<void>;
  /**
   * The source changed for `args`. A subscribed partition re-reads once and publishes only what
   * changed; a retained one is marked stale with no I/O; an unknown one is ignored. With `syncId`
   * a loaded partition re-reads at that exact committed position.
   */
  notifyChanged(args: TArgs, options?: MemoryCollectionPublishOptions): Promise<void>;
  /** Waits for any in-flight read or change already queued for `args` to finish publishing. */
  flush(args: TArgs): Promise<void>;
  /**
   * Invalidates a partition (or every partition): new epoch, cleared entries and unloaded state.
   * The next read is a full snapshot; the next explicit publish nudges subscribers with a new
   * epoch so they catch up from a rebuilt snapshot.
   */
  invalidate(args?: TArgs): void;
  /** Forgets a partition, now or when its last subscriber leaves. Its next epoch is new. */
  evict(args: TArgs): void;
  /** Detaches from the source and rejects later reads. */
  close(): void;
  /** Like `close`, after waiting for queued work to settle. */
  closeAndDrain(): Promise<void>;
};

type Entry<TItem, TMeta> =
  { kind: 'item'; id: string; item: TItem } | { kind: 'meta'; meta: TMeta };

interface Partition<TArgs, TItem, TMeta> {
  key: string;
  args: TArgs;
  epoch: string;
  // Items and metadata share one sync-id space, so a cursor covers both.
  entries: VersionedCollection<Entry<TItem, TMeta>>;
  subscribers: Set<(frame: SyncLiveFrame<SyncCollectionDelta<TItem, TMeta>>) => void>;
  loaded: boolean;
  /** The source changed while nobody subscribed; re-read before the next read. */
  dirty: boolean;
  evictWhenIdle: boolean;
  /** Serializes reads and changes so a slow read never overwrites a newer change. */
  queue: Promise<void>;
}

const META_ID = 'meta';
const ITEM_PREFIX = 'item:';
const DEFAULT_MAX_RETAINED_PARTITIONS = 128;

/**
 * A collection backend that keeps versioned partitions in memory over any source of truth.
 * Subscribed partitions stay current; unsubscribed ones are retained in a bounded LRU so a
 * returning client gets only the changes since its cursor.
 */
export function createMemoryCollectionBackend<TArgs, TItem, TMeta>(
  options: MemoryCollectionBackendOptions<TArgs, TItem, TMeta>,
): MemoryCollectionBackend<TArgs, TItem, TMeta> {
  type Part = Partition<TArgs, TItem, TMeta>;
  type Delta = SyncCollectionDelta<TItem, TMeta>;
  const { resource, sequencer } = options;
  const maxRetained = options.maxRetainedPartitions ?? DEFAULT_MAX_RETAINED_PARTITIONS;
  if (!Number.isSafeInteger(maxRetained) || maxRetained < 1) {
    throw new RangeError('maxRetainedPartitions must be a positive integer');
  }
  const reportError = (error: unknown, args: TArgs, context: string = 'source change'): void => {
    if (options.onError) options.onError(error, args);
    else console.error(`[ophinion/daemon] ${resource.prefix} ${context}`, error);
  };
  const partitions = new Map<string, Part>();
  // Unsubscribed partitions, least recently used first.
  const retained = new Map<string, Part>();
  let closed = false;

  const itemEntry = (item: TItem): Entry<TItem, TMeta> => ({
    kind: 'item',
    id: resource.itemId(item),
    item,
  });
  const entryId = (entry: Entry<TItem, TMeta>): string =>
    entry.kind === 'meta' ? META_ID : `${ITEM_PREFIX}${entry.id}`;

  const newEntries = (): VersionedCollection<Entry<TItem, TMeta>> =>
    new VersionedCollection({
      getId: entryId,
      allocateSyncId: () => sequencer.next(),
      maxTombstones: options.maxTombstones,
    });

  const createPartition = (key: string, args: TArgs): Part => ({
    key,
    args,
    epoch: randomUUID(),
    entries: newEntries(),
    subscribers: new Set(),
    loaded: false,
    dirty: false,
    evictWhenIdle: false,
    queue: Promise.resolve(),
  });

  const resolveSyncId = (publishOptions?: MemoryCollectionPublishOptions): number | undefined => {
    const syncId = publishOptions?.syncId;
    if (syncId === undefined) return undefined;
    if (!Number.isSafeInteger(syncId) || syncId < 0) {
      throw new RangeError('Collection publish syncId must be a non-negative safe integer');
    }
    return syncId;
  };

  const retain = (partition: Part): void => {
    retained.delete(partition.key);
    retained.set(partition.key, partition);
    while (retained.size > maxRetained) {
      const oldest = retained.keys().next().value;
      if (oldest === undefined) return;
      retained.delete(oldest);
      partitions.delete(oldest);
    }
  };

  const obtain = (args: TArgs): Part => {
    if (closed) throw new Error(`Synced collection '${resource.prefix}' is closed`);
    const key = resource.key(args);
    let partition = partitions.get(key);
    if (!partition) {
      partition = createPartition(key, args);
      partitions.set(key, partition);
    }
    if (partition.subscribers.size === 0) retain(partition);
    return partition;
  };

  const enqueue = <T>(partition: Part, task: () => T | Promise<T>): Promise<T> => {
    const result = partition.queue.then(task, task);
    partition.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const publishDelta = (partition: Part, syncId: number, delta: Delta): void => {
    const frame = { epoch: partition.epoch, syncId, event: delta };
    for (const emit of Array.from(partition.subscribers)) {
      if (!partition.subscribers.has(emit)) continue;
      try {
        emit(frame);
      } catch (error) {
        reportError(error, partition.args, 'subscriber');
      }
    }
  };

  interface PendingDelta {
    syncId: number;
    delta: Delta;
  }

  const apply = (
    partition: Part,
    change: (entries: Part['entries']) => PendingDelta | null,
  ): Delta | null => {
    const pending = change(partition.entries);
    if (!pending) return null;
    publishDelta(partition, pending.syncId, pending.delta);
    return pending.delta;
  };

  const replaceState = (
    entries: Part['entries'],
    state: CollectionSourceState<TItem, TMeta>,
    syncId?: number,
  ): PendingDelta | null => {
    const values = [...state.items.map(itemEntry), { kind: 'meta' as const, meta: state.meta }];
    const changes =
      syncId === undefined ? entries.replaceAll(values) : entries.replaceAllAt(values, syncId);
    if (changes.upserts.length === 0 && changes.removals.length === 0) return null;
    const upserts: VersionedItem<TItem>[] = [];
    let meta: { value: TMeta } | undefined;
    let head = 0;
    for (const entry of changes.upserts) {
      head = Math.max(head, entry.syncId);
      if (entry.value.kind === 'meta') meta = { value: entry.value.meta };
      else upserts.push({ syncId: entry.syncId, value: entry.value.item });
    }
    const removals = changes.removals.map(({ id, syncId: removalSyncId }) => {
      head = Math.max(head, removalSyncId);
      return { id: id.slice(ITEM_PREFIX.length), syncId: removalSyncId };
    });
    if (upserts.length === 0 && removals.length === 0 && meta === undefined) return null;
    return {
      syncId: head,
      delta: {
        upserts,
        removals,
        ...(meta ? { meta: meta.value } : {}),
      },
    };
  };

  const load = async (partition: Part, syncId?: number): Promise<void> => {
    partition.dirty = false;
    let state: CollectionSourceState<TItem, TMeta>;
    try {
      state = await options.read(partition.args);
    } catch (error) {
      partition.dirty = true;
      throw error;
    }
    // Nobody holds a cursor in a new epoch, so the first load publishes nothing. Initial entries
    // are labelled with the current committed position without allocating a new global id.
    if (!partition.loaded) {
      partition.loaded = true;
      const explicit =
        syncId ?? (options.initialSyncIds === 'current' ? sequencer.current() : undefined);
      const pending = replaceState(partition.entries, state, explicit);
      if (syncId !== undefined && partition.subscribers.size > 0 && pending) {
        publishDelta(partition, pending.syncId, pending.delta);
      }
      return;
    }
    apply(partition, (entries) => replaceState(entries, state, syncId));
  };

  // Direct changes only touch partitions whose state is already in memory; anything else is
  // read from the source when it is next needed.
  const mutate = (
    args: TArgs,
    change: (entries: Part['entries']) => PendingDelta | null,
  ): Promise<void> => {
    const partition = partitions.get(resource.key(args));
    if (!partition || closed) return Promise.resolve();
    return enqueue(partition, () => {
      if (partition.loaded) apply(partition, change);
    });
  };

  const toDelta = (read: CollectionRead<Entry<TItem, TMeta>>): Delta => {
    const upserts: VersionedItem<TItem>[] = [];
    let meta: { value: TMeta } | undefined;
    for (const { syncId, value } of read.values) {
      if (value.kind === 'meta') meta = { value: value.meta };
      else upserts.push({ syncId, value: value.item });
    }
    return {
      upserts,
      removals: read.removals.map(({ id, syncId }) => ({
        id: id.slice(ITEM_PREFIX.length),
        syncId,
      })),
      ...(meta ? { meta: meta.value } : {}),
    };
  };

  const toSnapshot = (
    partition: Part,
    headSyncId: number,
  ): SyncCollectionSnapshot<TItem, TMeta> => {
    const items: VersionedItem<TItem>[] = [];
    let meta: { value: TMeta } | undefined;
    for (const { syncId, value } of partition.entries.readSnapshot(headSyncId).values) {
      if (value.kind === 'meta') meta = { value: value.meta };
      else items.push({ syncId, value: value.item });
    }
    if (!meta) throw new Error(`Synced collection '${resource.prefix}' has no metadata`);
    return { items, meta: meta.value };
  };

  const readPartition = (
    partition: Part,
    cursor: SyncCursor | undefined,
  ): SyncReadResult<SyncCollectionSnapshot<TItem, TMeta>, Delta> => {
    const headSyncId = sequencer.current();
    if (!cursor || cursor.epoch !== partition.epoch) {
      return {
        mode: 'snapshot',
        epoch: partition.epoch,
        headSyncId,
        reason: cursor ? 'epoch_changed' : 'no_cursor',
        snapshot: toSnapshot(partition, headSyncId),
      };
    }
    const changes = partition.entries.readAfter(cursor.afterSyncId, headSyncId);
    if (changes.mode === 'snapshot') {
      return {
        mode: 'snapshot',
        epoch: partition.epoch,
        headSyncId,
        reason: 'cursor_expired',
        snapshot: toSnapshot(partition, headSyncId),
      };
    }
    return { mode: 'changes', epoch: partition.epoch, headSyncId, delta: toDelta(changes) };
  };

  const notifyChanged = (
    args: TArgs,
    publishOptions?: MemoryCollectionPublishOptions,
  ): Promise<void> => {
    const syncId = resolveSyncId(publishOptions);
    const partition = partitions.get(resource.key(args));
    if (!partition || closed) return Promise.resolve();
    if (partition.subscribers.size === 0 && syncId === undefined) {
      partition.dirty = true;
      return Promise.resolve();
    }
    if (partition.subscribers.size === 0 && !partition.loaded) {
      partition.dirty = true;
      return Promise.resolve();
    }
    return enqueue(partition, () => load(partition, syncId));
  };

  const unsubscribeSource =
    options.onChange?.((args) => {
      void notifyChanged(args).catch((error: unknown) => reportError(error, args));
    }) ?? null;

  const invalidate = (args?: TArgs): void => {
    const targets =
      args === undefined
        ? Array.from(partitions.values())
        : [partitions.get(resource.key(args))].filter((part) => part !== undefined);
    for (const partition of targets) {
      void enqueue(partition, () => {
        partition.entries = newEntries();
        partition.epoch = randomUUID();
        partition.loaded = false;
        partition.dirty = true;
      });
    }
  };

  return {
    async read(args, cursor) {
      const partition = obtain(args);
      return enqueue(partition, async () => {
        while (!partition.loaded || partition.dirty) await load(partition);
        return readPartition(partition, cursor);
      });
    },
    subscribe(args, emit) {
      const partition = obtain(args);
      partition.subscribers.add(emit);
      if (partition.subscribers.size === 1) {
        retained.delete(partition.key);
        options.onActiveChange?.(partition.args, true);
      }
      return () => {
        if (!partition.subscribers.delete(emit) || partition.subscribers.size > 0) return;
        options.onActiveChange?.(partition.args, false);
        if (closed || partitions.get(partition.key) !== partition) return;
        if (partition.evictWhenIdle) partitions.delete(partition.key);
        else retain(partition);
      };
    },
    upsert: (args, item) =>
      mutate(args, (entries) => {
        const change = entries.replace(itemEntry(item));
        return change && change.value.kind === 'item'
          ? {
              syncId: change.syncId,
              delta: {
                upserts: [{ syncId: change.syncId, value: change.value.item }],
                removals: [],
              },
            }
          : null;
      }),
    remove: (args, id) =>
      mutate(args, (entries) => {
        const change = entries.remove(`${ITEM_PREFIX}${id}`);
        return change
          ? {
              syncId: change.syncId,
              delta: {
                upserts: [],
                removals: [{ id: change.id.slice(ITEM_PREFIX.length), syncId: change.syncId }],
              },
            }
          : null;
      }),
    setMeta: (args, meta) =>
      mutate(args, (entries) => {
        const change = entries.replace({ kind: 'meta', meta });
        return change && change.value.kind === 'meta'
          ? {
              syncId: change.syncId,
              delta: { upserts: [], removals: [], meta: change.value.meta },
            }
          : null;
      }),
    replaceAll(args, state, publishOptions) {
      const syncId = resolveSyncId(publishOptions);
      const partition = partitions.get(resource.key(args));
      if (!partition || closed) return Promise.resolve();
      return enqueue(partition, () => {
        if (partition.loaded) {
          apply(partition, (entries) => replaceState(entries, state, syncId));
          return;
        }
        // A subscriber from before invalidation needs a new-epoch frame so its client catches up.
        if (syncId !== undefined && partition.subscribers.size > 0) {
          partition.loaded = true;
          partition.dirty = false;
          const pending = replaceState(partition.entries, state, syncId);
          if (pending) publishDelta(partition, pending.syncId, pending.delta);
        }
      });
    },
    notifyChanged,
    invalidate,
    flush(args) {
      const partition = partitions.get(resource.key(args));
      return partition ? partition.queue : Promise.resolve();
    },
    evict(args) {
      const key = resource.key(args);
      const partition = partitions.get(key);
      if (!partition) return;
      if (partition.subscribers.size > 0) {
        partition.evictWhenIdle = true;
        return;
      }
      partitions.delete(key);
      retained.delete(key);
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribeSource?.();
      partitions.clear();
      retained.clear();
    },
    async closeAndDrain() {
      const pending = Array.from(partitions.values(), (partition) => partition.queue);
      this.close();
      await Promise.allSettled(pending);
    },
  };
}
