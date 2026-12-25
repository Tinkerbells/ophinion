/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type {
  SyncSnapshotReason,
  VersionedItem,
  VersionedRemoval,
} from '@ophinion/protocol/sync/descriptor';

export interface VersionedValue<T> {
  syncId: number;
  value: T;
}

export type CollectionSnapshotReason = Extract<SyncSnapshotReason, 'no_cursor' | 'cursor_expired'>;

export type CollectionRead<T> =
  | {
      mode: 'snapshot';
      reason: CollectionSnapshotReason | string;
      headSyncId: number;
      values: VersionedValue<T>[];
      removals: VersionedRemoval[];
    }
  | {
      mode: 'changes';
      headSyncId: number;
      values: VersionedValue<T>[];
      removals: VersionedRemoval[];
    };

export interface CollectionChanges<T> {
  upserts: VersionedItem<T>[];
  removals: VersionedRemoval[];
  headSyncId: number;
}

export type PublishedChange<T> =
  { kind: 'upsert'; syncId: number; value: T } | { kind: 'remove'; syncId: number; id: string };

export interface VersionedCollectionOptions<T> {
  getId(value: T): string;
  /** Allocates a daemon-global sync id. Called only when a write actually changes state. */
  allocateSyncId(): number;
  fingerprint?(value: T): string;
  /** Removals remembered before older cursors get a snapshot. Default 5,000. */
  maxTombstones?: number;
}

interface StoredValue<T> {
  syncId: number;
  fingerprint: string;
  value: T;
}

const DEFAULT_MAX_TOMBSTONES = 5_000;

/**
 * Latest-state projection for one keyed collection. Values and tombstones carry a global sync id
 * supplied by the injected allocator; this class is derived state, never the source of truth.
 */
export class VersionedCollection<T> {
  private readonly valuesById = new Map<string, StoredValue<T>>();
  private readonly tombstonesById = new Map<string, number>();
  private readonly getId: (value: T) => string;
  private readonly fingerprint: (value: T) => string;
  private readonly allocateSyncId: () => number;
  private readonly maxTombstones: number;
  private expiredThrough = 0;

  constructor(options: VersionedCollectionOptions<T>) {
    if (
      !Number.isSafeInteger(options.maxTombstones ?? DEFAULT_MAX_TOMBSTONES) ||
      (options.maxTombstones ?? 1) < 0
    ) {
      throw new RangeError('maxTombstones must be a non-negative integer');
    }
    this.getId = options.getId;
    this.fingerprint = options.fingerprint ?? ((value) => JSON.stringify(value));
    this.allocateSyncId = options.allocateSyncId;
    this.maxTombstones = options.maxTombstones ?? DEFAULT_MAX_TOMBSTONES;
  }

  /** Oldest sync id that is still fully covered by retained state: cursors below it expired. */
  get expiredThroughSyncId(): number {
    return this.expiredThrough;
  }

  sequenceFor(id: string): number | null {
    return this.valuesById.get(id)?.syncId ?? this.tombstonesById.get(id) ?? null;
  }

  replace(value: T, syncId?: number): Extract<PublishedChange<T>, { kind: 'upsert' }> | null {
    const id = this.getId(value);
    const fingerprint = this.fingerprint(value);
    const previous = this.valuesById.get(id);
    if (previous?.fingerprint === fingerprint) return null;

    const allocated = syncId ?? this.allocateSyncId();
    assertSyncId(allocated);
    this.valuesById.set(id, { syncId: allocated, fingerprint, value });
    this.tombstonesById.delete(id);
    return { kind: 'upsert', syncId: allocated, value };
  }

  remove(id: string, syncId?: number): Extract<PublishedChange<T>, { kind: 'remove' }> | null {
    if (!this.valuesById.has(id) && this.tombstonesById.has(id)) return null;
    if (!this.valuesById.delete(id) && !this.tombstonesById.has(id)) return null;

    const allocated = syncId ?? this.allocateSyncId();
    assertSyncId(allocated);
    this.tombstonesById.delete(id);
    this.tombstonesById.set(id, allocated);
    this.trimTombstones();
    return { kind: 'remove', syncId: allocated, id };
  }

  replaceAll(values: Iterable<T>): CollectionChanges<T> {
    return this.replaceAllWith(values, undefined);
  }

  /**
   * Rebuilds to `values` assigning one explicit committed sync id to every changed entry.
   * Retrying with the same state and sync id is a no-op.
   */
  replaceAllAt(values: Iterable<T>, syncId: number): CollectionChanges<T> {
    assertSyncId(syncId);
    return this.replaceAllWith(values, syncId);
  }

  private replaceAllWith(values: Iterable<T>, syncId: number | undefined): CollectionChanges<T> {
    const retainedIds = new Set<string>();
    const upserts: VersionedItem<T>[] = [];
    const removals: VersionedRemoval[] = [];
    for (const value of values) {
      const id = this.getId(value);
      retainedIds.add(id);
      const change = this.replace(value, syncId);
      if (change) upserts.push({ syncId: change.syncId, value: change.value });
    }
    for (const id of this.valuesById.keys()) {
      if (retainedIds.has(id)) continue;
      const change = this.remove(id, syncId);
      if (change) removals.push({ id: change.id, syncId: change.syncId });
    }
    return { upserts, removals, headSyncId: lastSyncId(upserts, removals) };
  }

  readSnapshot<TReason extends string = CollectionSnapshotReason>(
    headSyncId: number,
    reason: NoInfer<TReason> | CollectionSnapshotReason = 'no_cursor',
  ): CollectionRead<T> & { mode: 'snapshot'; reason: TReason | CollectionSnapshotReason } {
    return {
      mode: 'snapshot',
      reason,
      headSyncId,
      values: this.sortedValues(),
      removals: [],
    };
  }

  readAfter(afterSyncId: number, headSyncId: number): CollectionRead<T> {
    if (
      !Number.isSafeInteger(afterSyncId) ||
      afterSyncId < this.expiredThrough ||
      afterSyncId > headSyncId
    ) {
      return {
        mode: 'snapshot',
        reason: 'cursor_expired',
        headSyncId,
        values: this.sortedValues(),
        removals: [],
      };
    }
    return {
      mode: 'changes',
      headSyncId,
      values: this.sortedValues().filter((entry) => entry.syncId > afterSyncId),
      removals: Array.from(this.tombstonesById, ([id, syncId]) => ({ id, syncId }))
        .filter((entry) => entry.syncId > afterSyncId)
        .sort((left, right) => left.syncId - right.syncId || left.id.localeCompare(right.id)),
    };
  }

  private sortedValues(): VersionedValue<T>[] {
    return Array.from(this.valuesById.values())
      .map(({ syncId, value }) => ({ syncId, value }))
      .sort(
        (left, right) =>
          left.syncId - right.syncId ||
          this.getId(left.value).localeCompare(this.getId(right.value)),
      );
  }

  private trimTombstones(): void {
    while (this.tombstonesById.size > this.maxTombstones) {
      const oldest = this.tombstonesById.entries().next().value;
      if (!oldest) return;
      const [id, syncId] = oldest;
      this.tombstonesById.delete(id);
      this.expiredThrough = Math.max(this.expiredThrough, syncId);
    }
  }
}

/** Highest sync id among the changes, or 0. Callers pass the head captured with `allocateSyncId`. */
function lastSyncId<T>(upserts: VersionedItem<T>[], removals: VersionedRemoval[]): number {
  let head = 0;
  for (const entry of upserts) head = Math.max(head, entry.syncId);
  for (const entry of removals) head = Math.max(head, entry.syncId);
  return head;
}

function assertSyncId(syncId: number): void {
  if (!Number.isSafeInteger(syncId) || syncId < 0) {
    throw new RangeError('Sync id must be a non-negative safe integer');
  }
}
