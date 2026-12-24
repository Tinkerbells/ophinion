// New file (not derived from Paseo): thin MobX adapter over a SyncStore; no React imports.

import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import { actionBound, computed, makeObservable, observableRef, runInAction } from 'mobx';
import type { SyncSnapshot, SyncStatus, SyncStore } from '../sync/index.js';

/**
 * Observable view of one sync store. Treated as immutable snapshot references; the adapter
 * assigns references rather than deep-copying state. Disposal unsubscribes and freezes updates.
 */
export class MobxSyncedModel<TState> {
  status: SyncStatus = 'loading';
  data: TState | null = null;
  hasOlder = false;
  loadingOlder = false;
  error: SyncErrorEnvelope | null = null;
  pending: ReadonlySet<string> = new Set();
  rejected: ReadonlyMap<string, SyncErrorEnvelope> = new Map();
  private readonly store: SyncStore<TState>;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(store: SyncStore<TState>) {
    this.store = store;
    makeObservable(this, {
      status: observableRef,
      data: observableRef,
      hasOlder: observableRef,
      loadingOlder: observableRef,
      error: observableRef,
      pending: observableRef,
      rejected: observableRef,
      isReady: computed,
      isStale: computed,
      retry: actionBound,
      loadOlder: actionBound,
      clearRejection: actionBound,
      dispose: actionBound,
    });
    this.apply(store.getSnapshot());
    this.unsubscribe = store.subscribe(() => {
      if (this.disposed) return;
      this.apply(store.getSnapshot());
    });
  }

  get isReady(): boolean {
    return this.status === 'ready';
  }

  get isStale(): boolean {
    return this.status === 'stale';
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  retry(): void {
    if (this.disposed) return;
    this.store.retry();
  }

  loadOlder(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.store.loadOlder();
  }

  clearRejection(key: string): void {
    if (this.disposed) return;
    this.rejected = withoutKey(this.rejected, key);
    if (this.store.clearRejection) {
      this.store.clearRejection(key);
      const snapshot = this.store.getSnapshot();
      if (snapshot.rejected !== this.rejected) this.apply(snapshot);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private apply(snapshot: SyncSnapshot<TState>): void {
    if (this.disposed) return;
    runInAction(() => {
      this.status = snapshot.status;
      this.data = snapshot.data;
      this.hasOlder = snapshot.hasOlder;
      this.loadingOlder = snapshot.loadingOlder;
      this.error = snapshot.error;
      this.pending = snapshot.pending;
      this.rejected = snapshot.rejected;
    });
  }
}

function withoutKey(
  map: ReadonlyMap<string, SyncErrorEnvelope>,
  key: string,
): ReadonlyMap<string, SyncErrorEnvelope> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}
