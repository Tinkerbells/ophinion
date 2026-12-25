/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/hooks/use-providers-snapshot.ts, packages/app/src/data/providers-snapshot.ts
 * and packages/app/src/data/provider-snapshot-cache.ts (stale/freshness classification and
 * coalesced refresh orchestration adapted to MobX-free client bindings).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

// Client-side provider catalog freshness and command orchestration. No React or MobX imports:
// the app MobX model consumes these views and commands through its own observable layer.

import type {
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderModelCuration,
  ProviderTypesResult,
} from '@ophinion/protocol/llm';
import type { CollectionState, SyncStatus, SyncStore } from '../sync/index.js';
import { SyncRpcError } from '../sync/index.js';
import type { ProviderTypesCache } from './provider-types-cache.js';
import { redactHostPaths } from './validation.js';

export const DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS = 5 * 60_000;

export interface ProviderRefreshBackoff {
  readonly initialMs?: number;
  readonly maxMs?: number;
  readonly factor?: number;
}

export type ProviderCatalogFreshnessReason = 'fresh' | 'stale-flag' | 'unchecked' | 'expired';

export interface ProviderCatalogFreshness {
  readonly stale: boolean;
  readonly checkedAt: string | null;
  readonly reason: ProviderCatalogFreshnessReason;
}

export interface ProviderCatalogFreshnessOptions {
  readonly now?: () => number;
  readonly freshnessWindowMs?: number;
}

export interface ProviderCatalogError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export type ProviderCatalogRefreshOutcome =
  | 'refreshed'
  | 'skipped-fresh'
  | 'skipped-backoff'
  | 'disconnected'
  | 'missing'
  | 'disabled'
  | 'failed';

export interface ProviderCatalogView {
  readonly configId: string;
  readonly snapshot: ProviderConfigSnapshot | null;
  readonly syncStatus: SyncStatus;
  readonly connected: boolean;
  readonly canMutate: boolean;
  readonly stale: boolean;
  readonly checkedAt: string | null;
  readonly busy: boolean;
  readonly refreshing: boolean;
  readonly testing: boolean;
  readonly lastError: ProviderCatalogError | null;
  readonly backoffUntil: number | null;
}

export interface ProviderCatalogCommands {
  setProviderConfig(config: ProviderConfig): Promise<{ snapshot: ProviderConfigSnapshot }>;
  setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<{ snapshot: ProviderConfigSnapshot }>;
  getProviderTypes(types?: string[]): Promise<ProviderTypesResult>;
  refreshCatalog(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }>;
  testProvider(configId: string): Promise<{ snapshot: ProviderConfigSnapshot }>;
}

export interface ProviderCatalogControllerOptions {
  readonly settings: ProviderCatalogCommands;
  readonly providers: SyncStore<CollectionState<ProviderConfigSnapshot, null>>;
  /** Connection gate; omitted means connected (standalone tests and simple wiring). */
  readonly isConnected?: () => boolean;
  /** Optional status subscription so views and listener notifications follow connection changes. */
  readonly subscribeConnection?: (listener: () => void) => () => void;
  readonly providerTypesCache?: ProviderTypesCache;
  readonly now?: () => number;
  readonly freshnessWindowMs?: number;
  readonly backoff?: ProviderRefreshBackoff;
  readonly onError?: (error: unknown, context: string) => void;
}

interface OperationState {
  inFlight: Promise<ProviderConfigSnapshot> | null;
  inFlightKind: 'refresh' | 'test' | null;
  attempts: number;
  nextAllowedAt: number;
  lastError: ProviderCatalogError | null;
}

/**
 * Derives stale/checked state from the last-known snapshot. Missing or unparseable `fetchedAt`
 * is explicitly unchecked and never fabricated; `catalog.stale` always wins; old timestamps are
 * expired relative to the freshness window.
 */
export function classifyProviderCatalog(
  snapshot: Pick<ProviderConfigSnapshot, 'catalog'>,
  options: ProviderCatalogFreshnessOptions = {},
): ProviderCatalogFreshness {
  const now = options.now ?? Date.now;
  const windowMs = options.freshnessWindowMs ?? DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS;
  const fetchedAt = snapshot.catalog.fetchedAt;
  const parsed = typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : Number.NaN;
  const checkedAt = typeof fetchedAt === 'string' && Number.isFinite(parsed) ? fetchedAt : null;
  if (snapshot.catalog.stale === true) {
    return { stale: true, checkedAt, reason: 'stale-flag' };
  }
  if (checkedAt === null) {
    return { stale: true, checkedAt: null, reason: 'unchecked' };
  }
  if (now() - parsed >= windowMs) {
    return { stale: true, checkedAt, reason: 'expired' };
  }
  return { stale: false, checkedAt, reason: 'fresh' };
}

function notConnectedError(): SyncRpcError {
  return new SyncRpcError({
    code: 'unavailable',
    message: 'Not connected to the daemon',
    retryable: true,
  });
}

function toCatalogError(error: unknown): ProviderCatalogError {
  const envelope =
    typeof error === 'object' && error !== null && 'envelope' in error ? error.envelope : undefined;
  if (typeof envelope === 'object' && envelope !== null) {
    const record = envelope as Record<string, unknown>;
    if (
      typeof record.code === 'string' &&
      typeof record.message === 'string' &&
      typeof record.retryable === 'boolean'
    ) {
      return {
        code: record.code,
        message: redactHostPaths(record.message).slice(0, 240),
        retryable: record.retryable,
      };
    }
  }
  const message =
    error instanceof Error && error.message.length > 0
      ? redactHostPaths(error.message).slice(0, 240)
      : 'Provider refresh failed';
  return { code: 'unavailable', message, retryable: true };
}

function positiveNumber(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return resolved;
}

/**
 * Coalesced refresh-if-stale, explicit refresh/test bypass and model curation commands over one
 * provider sync store. At most one refresh/test request per provider is in flight; automatic
 * attempts respect the freshness window and bounded failure backoff; disconnected callers send
 * nothing. The store remains the source of truth: refresh results are folded from sync snapshots.
 */
export class ProviderCatalogController {
  private readonly settings: ProviderCatalogCommands;
  private readonly providers: SyncStore<CollectionState<ProviderConfigSnapshot, null>>;
  private readonly isConnected: (() => boolean) | undefined;
  private readonly providerTypesCache: ProviderTypesCache | undefined;
  private readonly now: () => number;
  private readonly freshnessWindowMs: number;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly backoffFactor: number;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly operations = new Map<string, OperationState>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeStore: () => void;
  private readonly unsubscribeConnection: (() => void) | null;
  private disposed = false;

  constructor(options: ProviderCatalogControllerOptions) {
    this.settings = options.settings;
    this.providers = options.providers;
    this.isConnected = options.isConnected;
    this.providerTypesCache = options.providerTypesCache;
    this.now = options.now ?? Date.now;
    this.freshnessWindowMs = positiveNumber(
      options.freshnessWindowMs,
      DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS,
      'freshnessWindowMs',
    );
    this.backoffInitialMs = positiveNumber(options.backoff?.initialMs, 5_000, 'backoff.initialMs');
    this.backoffMaxMs = positiveNumber(options.backoff?.maxMs, 60_000, 'backoff.maxMs');
    this.backoffFactor = positiveNumber(options.backoff?.factor, 2, 'backoff.factor');
    this.onError = options.onError;
    this.unsubscribeStore = this.providers.subscribe(() => this.emit());
    this.unsubscribeConnection = options.subscribeConnection
      ? options.subscribeConnection(() => this.emit())
      : null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Reads the current derived view for one provider; never fabricates a check timestamp. */
  getView(configId: string): ProviderCatalogView {
    const storeSnapshot = this.providers.getSnapshot();
    const provider = this.snapshotOf(configId);
    const freshness = provider
      ? classifyProviderCatalog(provider, {
          now: this.now,
          freshnessWindowMs: this.freshnessWindowMs,
        })
      : null;
    const operation = this.operations.get(configId);
    const connected = this.connected();
    // Any non-ready store state (stale cache, error, retry) means last-known data is unverified.
    const stale = provider ? freshness?.stale === true || storeSnapshot.status !== 'ready' : false;
    return {
      configId,
      snapshot: provider,
      syncStatus: storeSnapshot.status,
      connected,
      canMutate: connected,
      stale,
      checkedAt: freshness?.checkedAt ?? null,
      busy: operation?.inFlightKind !== null && operation?.inFlightKind !== undefined,
      refreshing: operation?.inFlightKind === 'refresh',
      testing: operation?.inFlightKind === 'test',
      lastError: operation?.lastError ?? null,
      backoffUntil:
        operation && operation.nextAllowedAt > this.now() ? operation.nextAllowedAt : null,
    };
  }

  getViews(): ProviderCatalogView[] {
    const items = this.providers.getSnapshot().data?.items ?? [];
    return items.map((item) => this.getView(item.id));
  }

  /** Emits a listener notification after connection state changes. */
  notifyConnectionChanged(): void {
    this.emit();
  }

  /**
   * Coalesced stale refresh: skips fresh/disabled providers, respects failures' backoff and
   * sends nothing while disconnected. Concurrent opens share one in-flight request.
   */
  async refreshIfStale(configId: string): Promise<ProviderCatalogRefreshOutcome> {
    const provider = this.snapshotOf(configId);
    if (!provider) return 'missing';
    if (!provider.enabled || provider.status.state === 'disabled') return 'disabled';
    const freshness = classifyProviderCatalog(provider, {
      now: this.now,
      freshnessWindowMs: this.freshnessWindowMs,
    });
    const storeStatus = this.providers.getSnapshot().status;
    if (!freshness.stale && storeStatus === 'ready') return 'skipped-fresh';
    if (!this.connected()) return 'disconnected';
    const operation = this.ensureOperation(configId);
    if (operation.inFlight) {
      try {
        await operation.inFlight;
        return 'refreshed';
      } catch {
        return 'failed';
      }
    }
    if (this.now() < operation.nextAllowedAt) return 'skipped-backoff';
    try {
      await this.startOperation(configId, 'refresh', () => this.settings.refreshCatalog(configId));
      return 'refreshed';
    } catch {
      return 'failed';
    }
  }

  /** Opens all known providers, requesting at most one refresh per stale provider. */
  async refreshAllIfStale(): Promise<
    Array<{ readonly configId: string; readonly outcome: ProviderCatalogRefreshOutcome }>
  > {
    const items = this.providers.getSnapshot().data?.items ?? [];
    return Promise.all(
      items.map(async (item) => ({
        configId: item.id,
        outcome: await this.refreshIfStale(item.id),
      })),
    );
  }

  /** Explicit refresh: always bypasses freshness and failure backoff. Sends nothing disconnected. */
  async refreshCatalog(configId: string): Promise<ProviderConfigSnapshot> {
    this.requireConnected();
    const result = await this.startOperation(configId, 'refresh', () =>
      this.settings.refreshCatalog(configId),
    );
    return result;
  }

  /** Explicit probe: bypasses throttle and coalesces with an already running provider operation. */
  async testProvider(configId: string): Promise<ProviderConfigSnapshot> {
    this.requireConnected();
    const result = await this.startOperation(configId, 'test', () =>
      this.settings.testProvider(configId),
    );
    return result;
  }

  async setProviderConfig(config: ProviderConfig): Promise<ProviderConfigSnapshot> {
    this.requireConnected();
    const result = await this.settings.setProviderConfig(config);
    return result.snapshot;
  }

  async setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<ProviderConfigSnapshot> {
    this.requireConnected();
    const result = await this.settings.setProviderModels(configId, models);
    return result.snapshot;
  }

  /** Fetches metadata while connected (caching it) or returns the daemon-scoped cache offline. */
  async getProviderTypes(types?: string[]): Promise<ProviderTypesResult> {
    if (!this.connected()) {
      const cached = await this.loadCachedProviderTypes();
      if (cached) return filterProviderTypes(cached, types);
      throw notConnectedError();
    }
    const result = await this.settings.getProviderTypes(types);
    if (this.providerTypesCache && types === undefined) {
      try {
        await this.providerTypesCache.save(result);
      } catch (error) {
        this.report(error, 'provider types cache save');
      }
    }
    return result;
  }

  async loadCachedProviderTypes(): Promise<ProviderTypesResult | null> {
    if (!this.providerTypesCache) return null;
    try {
      return await this.providerTypesCache.load();
    } catch (error) {
      this.report(error, 'provider types cache load');
      return null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeStore();
    this.unsubscribeConnection?.();
    this.listeners.clear();
    this.operations.clear();
  }

  private connected(): boolean {
    return this.isConnected ? this.isConnected() : true;
  }

  private requireConnected(): void {
    if (!this.connected()) throw notConnectedError();
  }

  private snapshotOf(configId: string): ProviderConfigSnapshot | null {
    const data = this.providers.getSnapshot().data;
    if (!data) return null;
    const direct = data.byId.get(configId);
    if (direct) return direct;
    return data.items.find((item) => item.id === configId) ?? null;
  }

  private ensureOperation(configId: string): OperationState {
    let state = this.operations.get(configId);
    if (!state) {
      state = {
        inFlight: null,
        inFlightKind: null,
        attempts: 0,
        nextAllowedAt: 0,
        lastError: null,
      };
      this.operations.set(configId, state);
    }
    return state;
  }

  private startOperation(
    configId: string,
    kind: 'refresh' | 'test',
    command: () => Promise<{ snapshot: ProviderConfigSnapshot }>,
  ): Promise<ProviderConfigSnapshot> {
    const state = this.ensureOperation(configId);
    if (state.inFlight) return state.inFlight;
    state.inFlightKind = kind;
    const promise = Promise.resolve()
      .then(command)
      .then((result) => {
        state.attempts = 0;
        state.nextAllowedAt = 0;
        state.lastError = null;
        return result.snapshot;
      })
      .catch((error: unknown) => {
        state.attempts += 1;
        state.nextAllowedAt = this.now() + this.backoffDelay(state.attempts);
        state.lastError = toCatalogError(error);
        throw error;
      })
      .finally(() => {
        state.inFlight = null;
        state.inFlightKind = null;
        this.emit();
      });
    state.inFlight = promise;
    this.emit();
    return promise;
  }

  private backoffDelay(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    const delay = this.backoffInitialMs * Math.pow(this.backoffFactor, exponent);
    if (!Number.isFinite(delay)) return this.backoffMaxMs;
    return Math.min(this.backoffMaxMs, delay);
  }

  private emit(): void {
    if (this.disposed) return;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private report(error: unknown, context: string): void {
    this.onError?.(error, context);
  }
}

function filterProviderTypes(
  result: ProviderTypesResult,
  types: string[] | undefined,
): ProviderTypesResult {
  if (types === undefined) return result;
  const allowed = new Set(types);
  return {
    ...result,
    types: result.types.filter((entry) => allowed.has(entry.type)),
  };
}

export function createProviderCatalogController(
  options: ProviderCatalogControllerOptions,
): ProviderCatalogController {
  return new ProviderCatalogController(options);
}
