/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Adapted from Paseo's sync registry: optimistic overlays, pending keys and rejected state.

import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';

/** An uncommitted local transform layered over authoritative server state. */
export interface SyncOptimisticOverlay<TState> {
  /** Transforms the current projected state (authoritative plus earlier overlays). */
  apply: (state: TState | null) => TState | null;
  /** Optional key exposed in `snapshot.pending` while this overlay is active. */
  key?: string;
  /** Returns true once authoritative server state reflects this change. */
  settled?: (authoritative: TState) => boolean;
}

/** Handle returned when an overlay is registered. Operations are idempotent. */
export interface SyncOptimisticHandle {
  /** The host accepted the mutation. Drops once authoritative state catches up. */
  commit(): void;
  /** The mutation failed or was refused. Removes the overlay immediately. */
  rollback(): void;
}

export interface OverlayStoreOptions {
  /** Rejected entries retained per partition. Default 64, oldest evicted first. */
  maxRejected?: number;
  /** Notified when a partition's projection or rejected state changed. */
  onChange?: (partitionKey: string) => void;
  /** Notified when a committed overlay stays pending and needs authoritative catch-up. */
  onCommit?: (partitionKey: string) => void;
}

interface ActiveOverlay<TState> {
  readonly id: number;
  readonly apply: (state: TState | null) => TState | null;
  readonly key?: string;
  readonly settled?: (authoritative: TState) => boolean;
  committed: boolean;
  /** Request counter stamp taken when commit() ran; reconciled by a causally later response. */
  committedAtRequestSeq?: number;
}

interface OverlayBucket<TState> {
  items: ActiveOverlay<TState>[];
  rejected: Map<string, SyncErrorEnvelope>;
}

export interface OverlayProjection<TState> {
  data: TState | null;
  pending: ReadonlySet<string>;
}

const NO_PENDING: ReadonlySet<string> = Object.freeze(new Set<string>());
const EMPTY_REJECTED: ReadonlyMap<string, SyncErrorEnvelope> = new Map();
export const DEFAULT_MAX_REJECTED = 64;

/**
 * Per-partition overlay buckets. Overlays stack in registration order and roll back
 * independently; committed overlays stay until authoritative state settles them or a causally
 * later response passes the commit. Rejections are bounded per partition. Memory only.
 */
export class OptimisticOverlayStore<TState = unknown> {
  private readonly buckets = new Map<string, OverlayBucket<TState>>();
  private readonly authoritative = new Map<string, TState>();
  private readonly maxRejected: number;
  private readonly onChange: ((partitionKey: string) => void) | undefined;
  private readonly onCommit: ((partitionKey: string) => void) | undefined;
  private nextId = 1;

  constructor(options: OverlayStoreOptions = {}) {
    this.maxRejected = options.maxRejected ?? DEFAULT_MAX_REJECTED;
    this.onChange = options.onChange;
    this.onCommit = options.onCommit;
  }

  add(partitionKey: string, overlay: SyncOptimisticOverlay<TState>): SyncOptimisticHandle {
    const id = this.nextId++;
    const active: ActiveOverlay<TState> = {
      id,
      apply: overlay.apply,
      ...(overlay.key !== undefined ? { key: overlay.key } : {}),
      ...(overlay.settled ? { settled: overlay.settled } : {}),
      committed: false,
    };
    const bucket = this.ensureBucket(partitionKey);
    if (overlay.key !== undefined) bucket.rejected.delete(overlay.key);
    bucket.items.push(active);
    this.onChange?.(partitionKey);
    return {
      commit: () => this.commit(partitionKey, id),
      rollback: () => this.removeById(partitionKey, id),
    };
  }

  /**
   * Marks an overlay committed. Without a `settled` predicate it drops immediately; otherwise it
   * stays visible until authoritative state settles it or a causally later response passes it.
   */
  commit(partitionKey: string, id: number): void {
    const bucket = this.buckets.get(partitionKey);
    const active = bucket?.items.find((item) => item.id === id);
    if (!active || active.committed) return;
    active.committed = true;
    if (!active.settled) {
      this.remove(partitionKey, active);
      return;
    }
    const authoritative = this.authoritative.get(partitionKey);
    if (authoritative !== undefined && active.settled(authoritative)) {
      this.remove(partitionKey, active);
      return;
    }
    this.onCommit?.(partitionKey);
  }

  /** Authoritative state changed: reconcile committed overlays against it. */
  reconcile(partitionKey: string, authoritative: TState, requestSeq?: number): void {
    this.authoritative.set(partitionKey, authoritative);
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return;
    let changed = false;
    const kept: ActiveOverlay<TState>[] = [];
    for (const overlay of bucket.items) {
      if (!overlay.committed) {
        kept.push(overlay);
        continue;
      }
      const satisfied = overlay.settled ? overlay.settled(authoritative) : true;
      const causallyPassed =
        requestSeq !== undefined &&
        overlay.committedAtRequestSeq !== undefined &&
        requestSeq > overlay.committedAtRequestSeq;
      if (satisfied || causallyPassed) {
        changed = true;
        continue;
      }
      kept.push(overlay);
    }
    if (!changed) return;
    bucket.items = kept;
    this.pruneBucket(partitionKey, bucket);
    this.onChange?.(partitionKey);
  }

  /** Removes committed overlays after a refusal or reset; uncommitted overlays remain. */
  dropCommitted(partitionKey: string): void {
    this.authoritative.delete(partitionKey);
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return;
    const remaining = bucket.items.filter((overlay) => !overlay.committed);
    if (remaining.length === bucket.items.length) return;
    bucket.items = remaining;
    this.pruneBucket(partitionKey, bucket);
    this.onChange?.(partitionKey);
  }

  /** Stamps committed overlays that do not have a commit request sequence yet. */
  markCommittedAt(partitionKey: string, requestSeq: number): void {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return;
    for (const overlay of bucket.items) {
      if (overlay.committed && overlay.committedAtRequestSeq === undefined) {
        overlay.committedAtRequestSeq = requestSeq;
      }
    }
  }

  hasUnreconciledCommit(partitionKey: string, requestSeq: number): boolean {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return false;
    return bucket.items.some(
      (overlay) =>
        overlay.committed &&
        overlay.committedAtRequestSeq !== undefined &&
        overlay.committedAtRequestSeq >= requestSeq,
    );
  }

  hasCommitted(partitionKey: string): boolean {
    const bucket = this.buckets.get(partitionKey);
    return bucket?.items.some((overlay) => overlay.committed) ?? false;
  }

  /** Records a rejection. Rolls back the given handle first when provided. */
  reject(
    partitionKey: string,
    error: SyncErrorEnvelope,
    key?: string,
    handle?: SyncOptimisticHandle,
  ): void {
    handle?.rollback();
    if (key === undefined) return;
    const bucket = this.ensureBucket(partitionKey);
    bucket.rejected.delete(key);
    bucket.rejected.set(key, error);
    while (bucket.rejected.size > this.maxRejected) {
      const oldest = bucket.rejected.keys().next().value;
      if (oldest === undefined) break;
      bucket.rejected.delete(oldest);
    }
    this.onChange?.(partitionKey);
  }

  clearRejection(partitionKey: string, key: string): void {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket || !bucket.rejected.delete(key)) return;
    this.pruneBucket(partitionKey, bucket);
    this.onChange?.(partitionKey);
  }

  rejectedOf(partitionKey: string): ReadonlyMap<string, SyncErrorEnvelope> {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket || bucket.rejected.size === 0) return EMPTY_REJECTED;
    return new Map(bucket.rejected);
  }

  hasBucket(partitionKey: string): boolean {
    return this.buckets.has(partitionKey);
  }

  project(partitionKey: string, authoritative: TState | null): OverlayProjection<TState> {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket || bucket.items.length === 0) {
      return { data: authoritative, pending: NO_PENDING };
    }
    let data: TState | null = authoritative;
    let pending: Set<string> | null = null;
    for (const overlay of bucket.items) {
      data = overlay.apply(data);
      if (overlay.key !== undefined) {
        pending ??= new Set();
        pending.add(overlay.key);
      }
    }
    return { data, pending: pending ?? NO_PENDING };
  }

  clear(): void {
    this.buckets.clear();
    this.authoritative.clear();
  }

  private ensureBucket(partitionKey: string): OverlayBucket<TState> {
    let bucket = this.buckets.get(partitionKey);
    if (!bucket) {
      bucket = { items: [], rejected: new Map() };
      this.buckets.set(partitionKey, bucket);
    }
    return bucket;
  }

  private removeById(partitionKey: string, id: number): void {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return;
    const index = bucket.items.findIndex((item) => item.id === id);
    if (index === -1) return;
    bucket.items.splice(index, 1);
    this.pruneBucket(partitionKey, bucket);
    this.onChange?.(partitionKey);
  }

  private remove(partitionKey: string, active: ActiveOverlay<TState>): void {
    const bucket = this.buckets.get(partitionKey);
    if (!bucket) return;
    const index = bucket.items.indexOf(active);
    if (index === -1) return;
    bucket.items.splice(index, 1);
    this.pruneBucket(partitionKey, bucket);
    this.onChange?.(partitionKey);
  }

  private pruneBucket(partitionKey: string, bucket: OverlayBucket<TState>): void {
    if (bucket.items.length === 0 && bucket.rejected.size === 0) {
      this.buckets.delete(partitionKey);
      this.authoritative.delete(partitionKey);
    }
  }
}
