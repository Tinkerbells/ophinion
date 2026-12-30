// New file (not derived from Paseo): MobX LLM settings/catalog model above routes. Owns the
// provider view state, catalog mapping and provider/routing/grant actions over one connection.

import {
  LLM_HIDDEN_MODELS_MAX_COUNT,
  LLM_ID_MAX_LENGTH,
  LLM_MANUAL_MODELS_MAX_COUNT,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_PURPOSE_MAX_LENGTH,
  LLM_ROUTE_FALLBACK_MAX_COUNT,
  LLM_ROUTE_FALLBACK_MAX_DEPTH,
  LLM_ROUTING_MAX_PURPOSES,
  LLM_SECRET_VALUE_MAX_LENGTH,
  LLM_TASK_MAX_COST_USD,
  type CallerGrant,
  type CatalogModel,
  type LlmRecoveryStatus,
  type ProviderConfig,
  type ProviderConfigSnapshot,
  type ProviderModelCuration,
  type ProviderStatus,
  type ProviderTypeMetadata,
  type Route,
  type RoutingConfig,
} from '@ophinion/protocol/llm';
import {
  DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS,
  LlmSettingsError,
  SyncRpcError,
  classifyProviderCatalog,
  encodeLlmRouteId,
  type LlmTaskSubmitClient,
  type ProviderCatalogError,
  type ProviderCatalogFreshnessReason,
  type ProviderCatalogRefreshOutcome,
  type TaskContentStream,
} from '@ophinion/client/llm';
import type { SyncStatus } from '@ophinion/client/sync';
import {
  actionBound,
  computed,
  makeObservable,
  observable,
  observableRef,
  runInAction,
} from 'mobx';
import type { ModelOption } from '@ophinion/ui';
import type { AsyncKeyValueStorage } from '@ophinion/client/llm';
import type { SharedHostSource } from '../learning/connection-source';
import {
  LlmConnection,
  type ChatHistoryConnection,
  type LlmConnectionHandle,
  type LlmConnectionStatus,
  type LlmSettingsCommands,
} from './connection';
import {
  isSecretSettingKey,
  providerConfigFromSnapshot,
  sanitizeLlmDiagnostic,
  validateProviderConfig as validateProviderConfiguration,
  type ProviderValidationResult,
} from './validation';

export type LlmChatAccess = 'unknown' | 'allowed' | 'missing';

export const LLM_CHAT_CALLER_ID = 'local';
export const LLM_CHAT_GRANT_GRANTS: readonly CallerGrant[] = Object.freeze(['llm.generate']);

export const LLM_NOT_CONNECTED_ERROR = 'Connect to the daemon before changing models.';
export const LLM_PROVIDER_SAVE_FAILED =
  'The provider configuration could not be saved. Check the values and try again.';
export const LLM_PROVIDER_REMOVE_FAILED =
  'The provider configuration could not be removed. Try again.';
export const LLM_PROVIDER_TEST_FAILED =
  'The provider test failed. Check its configuration and try again.';
export const LLM_PROVIDER_REFRESH_FAILED =
  'The provider catalog could not be refreshed. Try again.';
export const LLM_PROVIDER_SECRET_FAILED = 'The secret could not be updated. Try again.';
export const LLM_PROVIDER_MODELS_FAILED = 'The model list could not be updated. Try again.';
export const LLM_ROUTING_SAVE_FAILED =
  'The default route could not be saved. Check the route and try again.';
export const LLM_GRANT_FAILED =
  'Chat access could not be granted. Check the connection and try again.';
export const LLM_PROVIDER_TYPES_FAILED = 'Provider types could not be loaded. Try again.';
export const LLM_CONNECTION_FAILED_MESSAGE =
  'Could not connect to the daemon. Check the address and token, then try again.';
export const LLM_PROVIDER_BUSY_ERROR = 'Wait for the current provider change to finish.';

const EMPTY_PROVIDER_TYPES: readonly ProviderTypeMetadata[] = Object.freeze([]);
const EMPTY_FIELD_ERRORS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_PROVIDERS: readonly LlmProviderView[] = Object.freeze([]);
const EMPTY_MODEL_OPTIONS: readonly ModelOption[] = Object.freeze([]);

export interface LlmProviderCatalogView {
  readonly configId: string;
  readonly config: ProviderConfig;
  readonly snapshot: ProviderConfigSnapshot;
  readonly typeLabel: string | null;
  readonly label: string;
  readonly enabled: boolean;
  readonly status: ProviderStatus;
  readonly statusDiagnostic: string | null;
  readonly diagnostic: string | null;
  readonly catalog: ProviderConfigSnapshot['catalog'];
  readonly models: readonly CatalogModel[];
  readonly secretPresence: Readonly<Record<string, boolean>>;
  readonly stale: boolean;
  readonly freshnessReason: ProviderCatalogFreshnessReason;
  readonly checkedAt: string | null;
  readonly unchecked: boolean;
  readonly refreshing: boolean;
  readonly testing: boolean;
  readonly busy: boolean;
  readonly lastError: ProviderCatalogError | null;
  readonly backoffUntil: number | null;
  readonly syncStatus: SyncStatus;
  readonly connected: boolean;
  readonly canMutate: boolean;
  readonly readOnly: boolean;
  readonly updatedAt: string | null;
}

export type LlmProviderView = LlmProviderCatalogView;

export interface LlmProviderValidationOutcome extends ProviderValidationResult {
  readonly config?: ProviderConfig;
}

export type LlmProviderMutationResult =
  | { readonly ok: true; readonly snapshot: ProviderConfigSnapshot }
  | {
      readonly ok: false;
      readonly message: string;
      readonly fieldErrors: Readonly<Record<string, string>>;
    };

export type LlmActionResult =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface LlmSettingsModelOptions {
  readonly now?: () => number;
  readonly freshnessWindowMs?: number;
}

interface LocalProviderState {
  readonly rawItems: readonly ProviderConfigSnapshot[];
  readonly effective: Map<string, ProviderConfigSnapshot>;
  readonly lastNonEmptyCatalogs: Map<string, ProviderConfigSnapshot['catalog']>;
  readonly localSecretPresence: Map<string, Record<string, boolean>>;
}

function emptyProviderState(): LocalProviderState {
  return {
    rawItems: [],
    effective: new Map(),
    lastNonEmptyCatalogs: new Map(),
    localSecretPresence: new Map(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && value.trim().length > 0
  );
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- recursive route shape validation
function routeProblem(
  route: unknown,
  path: string,
  depth: number,
  counter: { count: number },
): string | null {
  if (depth > LLM_ROUTE_FALLBACK_MAX_DEPTH) return `${path} exceeds the fallback depth limit`;
  if (!isRecord(route)) return `${path} must be a route object`;
  counter.count += 1;
  if (counter.count > 256) return 'routing fallback graph is too large';
  for (const key of Object.keys(route)) {
    if (!['configId', 'model', 'toolPolicy', 'fallback'].includes(key)) {
      return `${path} has an unsupported field`;
    }
  }
  if (!nonBlank(route.configId, LLM_ID_MAX_LENGTH))
    return `${path} needs a provider configuration id`;
  if (route.model !== undefined && !nonBlank(route.model, LLM_MODEL_ID_MAX_LENGTH)) {
    return `${path} model id is malformed`;
  }
  if (route.fallback !== undefined) {
    if (!Array.isArray(route.fallback)) return `${path} fallback must be an array`;
    if (route.fallback.length > LLM_ROUTE_FALLBACK_MAX_COUNT) {
      return `${path} has too many fallback entries`;
    }
    for (let index = 0; index < route.fallback.length; index += 1) {
      const problem = routeProblem(
        route.fallback[index],
        `${path}.fallback.${index}`,
        depth + 1,
        counter,
      );
      if (problem !== null) return problem;
    }
  }
  return null;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- validates every routing field
function validateRoutingInput(routing: RoutingConfig | null): Readonly<Record<string, string>> {
  if (routing === null) return EMPTY_FIELD_ERRORS;
  const errors: Record<string, string> = {};
  if (!isRecord(routing)) {
    errors.routing = 'Routing configuration must be an object.';
    return errors;
  }
  const counter = { count: 0 };
  const defaultProblem = routeProblem(routing.defaultRoute, 'defaultRoute', 0, counter);
  if (defaultProblem !== null) errors.defaultRoute = defaultProblem;
  if (!isRecord(routing.purposes)) {
    errors.purposes = 'Purpose routes must be an object.';
  } else {
    const entries = Object.entries(routing.purposes);
    if (entries.length > LLM_ROUTING_MAX_PURPOSES) {
      errors.purposes = `Use at most ${LLM_ROUTING_MAX_PURPOSES} purpose routes.`;
    } else {
      for (const [purpose, route] of entries) {
        if (purpose.length === 0 || purpose.length > LLM_PURPOSE_MAX_LENGTH) {
          errors[`purposes.${purpose}`] = 'Purpose name is malformed.';
          continue;
        }
        const problem = routeProblem(route, `purposes.${purpose}`, 0, counter);
        if (problem !== null) errors[`purposes.${purpose}`] = problem;
      }
    }
  }
  if (routing.spendingCap !== undefined) {
    if (
      !isRecord(routing.spendingCap) ||
      routing.spendingCap.period !== 'daily' ||
      typeof routing.spendingCap.capUsd !== 'number' ||
      !Number.isFinite(routing.spendingCap.capUsd) ||
      routing.spendingCap.capUsd < 0 ||
      routing.spendingCap.capUsd > LLM_TASK_MAX_COST_USD
    ) {
      errors.spendingCap = 'Spending cap is malformed.';
    }
  }
  if (routing.updatedAt !== undefined && typeof routing.updatedAt !== 'string') {
    errors.updatedAt = 'Updated timestamp is malformed.';
  }
  return errors;
}

/**
 * MobX model for LLM providers, catalogs, routing and the explicit chat grant over the shared
 * window connection. Catalog rows remain visible while refreshes run; state clears on daemon or
 * connection switches.
 */
export class LlmSettingsModel {
  endpointDraft = '';
  tokenDraft = '';
  connectionStatus: LlmConnectionStatus = 'disconnected';
  connectionError: string | null = null;
  desktop = false;
  daemonId: string | null = null;

  providerTypes: readonly ProviderTypeMetadata[] = EMPTY_PROVIDER_TYPES;
  providerTypesLoaded = false;
  providerTypesLoading = false;
  providerTypesError: string | null = null;

  routing: RoutingConfig | null = null;
  routingSaving = false;
  routingError: string | null = null;
  recovery: LlmRecoveryStatus | null = null;

  catalogSyncStatus: SyncStatus = 'loading';
  catalogStoreError: string | null = null;

  providerSaving = false;
  providerActionError: string | null = null;
  providerFieldErrors: Readonly<Record<string, string>> = EMPTY_FIELD_ERRORS;
  secretSaving = false;
  secretError: string | null = null;

  chatAccess: LlmChatAccess = 'unknown';
  chatGrantBusy = false;
  chatGrantError: string | null = null;

  readonly connection: LlmConnectionHandle;
  private readonly now: () => number;
  private readonly freshnessWindowMs: number;
  private readonly connectFailure = observable.box<string | null>(null);
  private readonly localState = observable.box(0);
  private providerState: LocalProviderState = emptyProviderState();
  private listenerUnsub: (() => void) | null = null;
  private sessionUnsubs: Array<() => void> = [];
  private subscribedGeneration = 0;
  private lastClearEpoch = 0;
  private lastScopeKey: string | null = null;
  private disposed = false;
  private providerTypesPromise: Promise<void> | null = null;
  private providerTypesFromCache = false;

  constructor(connection: LlmConnectionHandle, options: LlmSettingsModelOptions = {}) {
    this.connection = connection;
    this.now = options.now ?? Date.now;
    this.freshnessWindowMs = options.freshnessWindowMs ?? DEFAULT_PROVIDER_FRESHNESS_WINDOW_MS;
    this.connectionStatus = connection.status;
    this.connectionError = connection.error;
    this.desktop = connection.desktop;
    this.daemonId = connection.daemonId;
    this.subscribedGeneration = connection.sessionGeneration;
    this.lastClearEpoch = connection.clearEpoch;
    this.lastScopeKey = connection.scopeKey;
    makeObservable(this, {
      endpointDraft: observableRef,
      tokenDraft: observableRef,
      connectionStatus: observableRef,
      connectionError: observableRef,
      desktop: observableRef,
      daemonId: observableRef,
      providerTypes: observableRef,
      providerTypesLoaded: observableRef,
      providerTypesLoading: observableRef,
      providerTypesError: observableRef,
      routing: observableRef,
      routingSaving: observableRef,
      routingError: observableRef,
      recovery: observableRef,
      catalogSyncStatus: observableRef,
      catalogStoreError: observableRef,
      providerSaving: observableRef,
      providerActionError: observableRef,
      providerFieldErrors: observableRef,
      secretSaving: observableRef,
      secretError: observableRef,
      chatAccess: observableRef,
      chatGrantBusy: observableRef,
      chatGrantError: observableRef,
      connected: computed,
      connecting: computed,
      connectError: computed,
      providers: computed,
      modelOptions: computed,
      catalogLoading: computed,
      catalogLoaded: computed,
      catalogEmpty: computed,
      catalogError: computed,
      catalogRefreshing: computed,
      providerBusy: computed,
      taskClient: computed,
      start: actionBound,
      dispose: actionBound,
      setEndpointDraft: actionBound,
      setTokenDraft: actionBound,
      connect: actionBound,
      disconnect: actionBound,
      loadProviderTypes: actionBound,
      openCatalog: actionBound,
      refreshIfStale: actionBound,
      refreshProvider: actionBound,
      testProvider: actionBound,
      saveProvider: actionBound,
      setProviderEnabled: actionBound,
      removeProvider: actionBound,
      setProviderSecret: actionBound,
      clearProviderSecret: actionBound,
      setProviderModels: actionBound,
      saveRouting: actionBound,
      setDefaultRoute: actionBound,
      allowChat: actionBound,
      reportChatUnauthorized: actionBound,
      clearProviderFeedback: actionBound,
      clearRoutingError: actionBound,
      clearSecretError: actionBound,
      clearChatGrantError: actionBound,
    });
  }

  // -------------------------------------------------------------------------
  // Connection view and actions
  // -------------------------------------------------------------------------

  get connected(): boolean {
    return this.connectionStatus === 'ready' && this.connection.isConnected;
  }

  get connecting(): boolean {
    return this.connectionStatus === 'connecting';
  }

  get connectError(): string | null {
    const failure = this.connectFailure.get();
    if (failure !== null) return failure;
    if (this.connectionStatus === 'error') {
      return this.connectionError ?? LLM_CONNECTION_FAILED_MESSAGE;
    }
    return null;
  }

  /** Task submit client while the shared connection is ready; null otherwise. */
  get taskClient(): LlmTaskSubmitClient | null {
    if (!this.connected) return null;
    return this.connection.settings ?? null;
  }

  get chatHistory(): ChatHistoryConnection | null {
    return this.connection.chatHistory ?? null;
  }

  subscribeChatConnection(listener: () => void): () => void {
    return this.connection.addChangeListener(listener);
  }

  /** Opens the ephemeral live content stream for an accepted task while connected. */
  openTaskContent(taskId: string): TaskContentStream | null {
    if (!this.connected) return null;
    return this.connection.openTaskContent?.(taskId) ?? null;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.disposed = false;
    if (this.listenerUnsub === null) {
      this.listenerUnsub = this.connection.addChangeListener(() => {
        this.syncConnection();
      });
    }
    this.connection.startShared();
    this.syncConnection();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const unsubscribe = this.listenerUnsub;
    this.listenerUnsub = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // The connection is being torn down.
      }
    }
    this.unsubscribeSession();
    this.tokenDraft = '';
    this.connection.dispose();
    this.lastClearEpoch = this.connection.clearEpoch;
    this.lastScopeKey = null;
    this.clearCatalogState();
    runInAction(() => {
      this.connectionStatus = 'disconnected';
      this.connectionError = null;
      this.daemonId = null;
    });
  }

  setEndpointDraft(value: string): void {
    if (this.disposed) return;
    this.endpointDraft = value;
    this.connectFailure.set(null);
  }

  setTokenDraft(value: string): void {
    if (this.disposed) return;
    this.tokenDraft = value;
    this.connectFailure.set(null);
  }

  connect(): void {
    if (this.disposed) return;
    if (this.desktop) return;
    if (this.connection.status === 'connecting') return;
    const endpoint = this.endpointDraft.trim();
    const token = this.tokenDraft;
    this.connectFailure.set(null);
    try {
      this.connection.connect(endpoint, token);
    } catch (error) {
      this.connectFailure.set(this.safeErrorMessage(error, LLM_CONNECTION_FAILED_MESSAGE));
      return;
    }
    this.tokenDraft = '';
    this.syncConnection();
  }

  disconnect(): void {
    if (this.disposed) return;
    this.connectFailure.set(null);
    try {
      this.connection.disconnect();
    } catch (error) {
      this.connectFailure.set(this.safeErrorMessage(error, LLM_CONNECTION_FAILED_MESSAGE));
      return;
    }
    this.tokenDraft = '';
    this.syncConnection();
  }

  // -------------------------------------------------------------------------
  // Catalog presentation
  // -------------------------------------------------------------------------

  get providers(): readonly LlmProviderCatalogView[] {
    this.localState.get();
    if (this.providerState.rawItems.length === 0) return EMPTY_PROVIDERS;
    const controller = this.connection.controller;
    const connected = this.connected;
    const views: LlmProviderCatalogView[] = [];
    for (const item of this.providerState.rawItems) {
      const rawEffective = this.providerState.effective.get(item.id) ?? item;
      const effective = this.sanitizeSnapshot(rawEffective);
      const controllerView = controller?.getView(item.id) ?? null;
      const freshness = classifyProviderCatalog(effective, {
        now: this.now,
        freshnessWindowMs: this.freshnessWindowMs,
      });
      const syncStatus = controllerView?.syncStatus ?? this.catalogSyncStatus;
      const viewConnected = controllerView?.connected ?? connected;
      const stale =
        freshness.stale ||
        controllerView?.stale === true ||
        syncStatus !== 'ready' ||
        !connected ||
        !viewConnected;
      const metadata = this.providerTypes.find((entry) => entry.type === effective.type) ?? null;
      const override = this.providerState.localSecretPresence.get(effective.id);
      const secretPresence: Record<string, boolean> = {
        ...effective.secretPresence,
        ...(override ?? {}),
      };
      const status: ProviderStatus =
        !effective.enabled || effective.status.state === 'disabled'
          ? 'disabled'
          : effective.status.state;
      const statusDiagnostic = effective.status.diagnostic ?? null;
      const diagnostic = effective.diagnostic ?? null;
      const lastError = controllerView?.lastError
        ? {
            code: controllerView.lastError.code,
            message: this.safeProbeError(controllerView.lastError),
            retryable: controllerView.lastError.retryable,
          }
        : null;
      const checkedAt = freshness.checkedAt ?? controllerView?.checkedAt ?? null;
      views.push({
        configId: effective.id,
        config: providerConfigFromSnapshot(effective),
        snapshot: effective,
        typeLabel: metadata?.label ?? null,
        label: effective.label,
        enabled: effective.enabled,
        status,
        statusDiagnostic,
        diagnostic,
        catalog: effective.catalog,
        models: effective.catalog.models,
        secretPresence,
        stale,
        freshnessReason: freshness.reason,
        checkedAt,
        unchecked: checkedAt === null,
        refreshing: controllerView?.refreshing === true,
        testing: controllerView?.testing === true,
        busy: controllerView?.busy === true,
        lastError,
        backoffUntil: controllerView?.backoffUntil ?? null,
        syncStatus,
        connected: viewConnected,
        canMutate: (controllerView?.canMutate ?? connected) && connected,
        readOnly: this.providerTypesLoaded && metadata === null,
        updatedAt: effective.updatedAt ?? null,
      });
    }
    return views;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- maps provider catalogs to shell options
  get modelOptions(): readonly ModelOption[] {
    this.localState.get();
    const views = this.providers;
    if (views.length === 0) return EMPTY_MODEL_OPTIONS;
    const options: ModelOption[] = [];
    for (const view of views) {
      for (const model of view.models) {
        let id: string;
        try {
          id = encodeLlmRouteId(view.configId, model.id);
        } catch {
          continue;
        }
        const disconnected = !view.connected || !this.connected;
        // A live provider may expose configured models without a discovery timestamp.
        // Only an unsynced store or explicitly unverified rows are display-only.
        const verified = view.syncStatus === 'ready' && view.catalog.stale !== true;
        const ready = view.enabled && view.status === 'ready' && verified && !disconnected;
        let unavailableReason: string | undefined;
        if (!ready) {
          if (!view.enabled || view.status === 'disabled') unavailableReason = 'disabled';
          else if (view.status !== 'ready') unavailableReason = view.status;
          else if (disconnected) unavailableReason = 'disconnected';
          else unavailableReason = 'stale';
        }
        const thinking =
          model.thinkingOptions && model.thinkingOptions.length > 0
            ? [...model.thinkingOptions]
            : undefined;
        options.push({
          id,
          label: model.label.length > 0 ? model.label : model.id,
          providerLabel: view.label,
          status: ready ? 'ready' : 'unavailable',
          ...(ready ? {} : { unavailableReason: unavailableReason ?? 'stale' }),
          ...(view.stale ? { stale: true } : {}),
          ...(thinking !== undefined ? { reasoningLevels: thinking } : {}),
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        });
      }
    }
    return options.length === 0 ? EMPTY_MODEL_OPTIONS : options;
  }

  get catalogLoading(): boolean {
    this.localState.get();
    if (this.providerState.rawItems.length > 0) return false;
    if (this.connected) return this.catalogSyncStatus === 'loading';
    if (this.connection.cacheRestoring === true) return true;
    return (
      this.desktop && this.connectionStatus === 'connecting' && this.catalogSyncStatus === 'loading'
    );
  }

  get catalogLoaded(): boolean {
    this.localState.get();
    return this.providerState.rawItems.length > 0 || this.catalogSyncStatus === 'ready';
  }

  get catalogEmpty(): boolean {
    this.localState.get();
    return this.catalogSyncStatus === 'ready' && this.providerState.rawItems.length === 0;
  }

  get catalogError(): string | null {
    this.localState.get();
    if (this.catalogStoreError !== null) return this.catalogStoreError;
    if (this.connectionStatus === 'error') return this.connectionError;
    return null;
  }

  get catalogRefreshing(): boolean {
    return this.providers.some((provider) => provider.busy);
  }

  get providerBusy(): boolean {
    return this.providerSaving || this.secretSaving || this.routingSaving || this.chatGrantBusy;
  }

  providerView(configId: string): LlmProviderCatalogView | null {
    return this.providers.find((provider) => provider.configId === configId) ?? null;
  }

  // -------------------------------------------------------------------------
  // Provider types and catalog refresh
  // -------------------------------------------------------------------------

  loadProviderTypes(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!force && this.providerTypesLoaded) return Promise.resolve();
    const controller = this.connection.controller;
    if (controller === null) {
      if (force) {
        runInAction(() => {
          this.providerTypesError = LLM_NOT_CONNECTED_ERROR;
        });
      }
      return Promise.resolve();
    }
    if (this.providerTypesLoading && this.providerTypesPromise !== null && !force) {
      return this.providerTypesPromise;
    }
    runInAction(() => {
      this.providerTypesLoading = true;
      this.providerTypesError = null;
    });
    const promise = this.performLoadProviderTypes(controller);
    this.providerTypesPromise = promise;
    void promise.finally(() => {
      if (this.providerTypesPromise === promise) this.providerTypesPromise = null;
    });
    return promise;
  }

  private async performLoadProviderTypes(
    controller: NonNullable<LlmConnectionHandle['controller']>,
  ): Promise<void> {
    const fromConnected = this.connected;
    if (fromConnected && this.providerTypesFromCache) this.providerTypesFromCache = false;
    try {
      const result = await controller.getProviderTypes();
      if (this.disposed) return;
      runInAction(() => {
        this.providerTypes = result.types;
        this.providerTypesLoaded = true;
        this.providerTypesFromCache = !fromConnected;
        this.providerTypesLoading = false;
        this.providerTypesError = null;
        this.localState.set(this.localState.get() + 1);
      });
    } catch (error) {
      if (this.disposed) return;
      runInAction(() => {
        this.providerTypesLoading = false;
        this.providerTypesError = this.safeOperationError(error, LLM_PROVIDER_TYPES_FAILED);
      });
    }
  }

  /** Opens Models or the picker: loads metadata and requests at most one stale refresh/provider. */
  async openCatalog(): Promise<void> {
    if (this.disposed) return;
    await Promise.all([this.loadProviderTypes(), this.refreshIfStale()]);
  }

  async refreshIfStale(
    configId?: string,
  ): Promise<ProviderCatalogRefreshOutcome | readonly ProviderCatalogRefreshOutcome[] | null> {
    if (this.disposed) return null;
    const controller = this.connection.controller;
    if (controller === null) return configId === undefined ? null : 'disconnected';
    try {
      if (configId !== undefined) {
        const outcome = await controller.refreshIfStale(configId);
        this.bumpLocalState();
        return outcome;
      }
      const outcomes = await controller.refreshAllIfStale();
      this.bumpLocalState();
      return outcomes.map((entry) => entry.outcome);
    } catch {
      this.bumpLocalState();
      return configId === undefined ? null : 'failed';
    }
  }

  async refreshProvider(configId: string): Promise<LlmProviderMutationResult> {
    if (this.disposed) return this.failure(LLM_PROVIDER_REFRESH_FAILED);
    const controller = this.connection.controller;
    if (controller === null || !this.connected) {
      return this.actionFailure(LLM_NOT_CONNECTED_ERROR);
    }
    runInAction(() => {
      this.providerActionError = null;
    });
    try {
      const snapshot = await controller.refreshCatalog(configId);
      this.bumpLocalState();
      return { ok: true, snapshot };
    } catch (error) {
      const message = this.safeProbeErrorMessage(error, LLM_PROVIDER_REFRESH_FAILED);
      runInAction(() => {
        this.providerActionError = message;
      });
      this.bumpLocalState();
      return this.failure(message);
    }
  }

  async testProvider(configId: string): Promise<LlmProviderMutationResult> {
    if (this.disposed) return this.failure(LLM_PROVIDER_TEST_FAILED);
    const controller = this.connection.controller;
    if (controller === null || !this.connected) {
      return this.actionFailure(LLM_NOT_CONNECTED_ERROR);
    }
    runInAction(() => {
      this.providerActionError = null;
    });
    try {
      const snapshot = await controller.testProvider(configId);
      this.bumpLocalState();
      return { ok: true, snapshot };
    } catch (error) {
      const message = this.safeProbeErrorMessage(error, LLM_PROVIDER_TEST_FAILED);
      runInAction(() => {
        this.providerActionError = message;
      });
      this.bumpLocalState();
      return this.failure(message);
    }
  }

  // -------------------------------------------------------------------------
  // Provider CRUD, secrets and curation
  // -------------------------------------------------------------------------

  validateProviderConfig(
    config: ProviderConfig,
    secretPresenceOverride?: Readonly<Record<string, boolean>>,
  ): LlmProviderValidationOutcome {
    const existing = this.providerState.rawItems.find((item) => item.id === config.id);
    const override = this.providerState.localSecretPresence.get(config.id);
    const secretPresence: Record<string, boolean> = {
      ...(existing?.secretPresence ?? {}),
      ...(override ?? {}),
      ...(secretPresenceOverride ?? {}),
    };
    const result = validateProviderConfiguration(config, {
      types: this.providerTypes,
      typesLoaded: this.providerTypesLoaded,
      secretPresence,
    });
    return result.ok ? { ...result, config } : result;
  }

  async saveProvider(
    config: ProviderConfig,
    options: { readonly secretPresence?: Readonly<Record<string, boolean>> } = {},
  ): Promise<LlmProviderMutationResult> {
    if (this.disposed) return this.failure(LLM_PROVIDER_SAVE_FAILED);
    if (this.providerSaving) return this.actionFailure(LLM_PROVIDER_BUSY_ERROR);
    if (!this.providerTypesLoaded && this.connected) await this.loadProviderTypes();
    const validation = this.validateProviderConfig(config, options.secretPresence);
    if (!validation.ok) {
      runInAction(() => {
        this.providerFieldErrors = validation.fieldErrors;
        this.providerActionError = 'Check the highlighted fields and try again.';
      });
      return {
        ok: false,
        message: 'Check the highlighted fields and try again.',
        fieldErrors: validation.fieldErrors,
      };
    }
    const controller = this.connection.controller;
    const settings = this.connection.settings;
    if ((controller === null && settings === null) || !this.connected) {
      return this.actionFailure(LLM_NOT_CONNECTED_ERROR);
    }
    runInAction(() => {
      this.providerSaving = true;
      this.providerActionError = null;
      this.providerFieldErrors = EMPTY_FIELD_ERRORS;
    });
    try {
      const snapshot = controller
        ? await controller.setProviderConfig(config)
        : await (settings as LlmSettingsCommands).setProviderConfig(config).then((r) => r.snapshot);
      runInAction(() => {
        this.providerSaving = false;
        this.providerActionError = null;
        this.providerFieldErrors = EMPTY_FIELD_ERRORS;
      });
      this.bumpLocalState();
      return { ok: true, snapshot };
    } catch (error) {
      const mapped = this.mapMutationError(error, LLM_PROVIDER_SAVE_FAILED);
      runInAction(() => {
        this.providerSaving = false;
        this.providerActionError = mapped.message;
        this.providerFieldErrors = mapped.fieldErrors;
      });
      return { ok: false, message: mapped.message, fieldErrors: mapped.fieldErrors };
    }
  }

  async setProviderEnabled(configId: string, enabled: boolean): Promise<LlmProviderMutationResult> {
    const snapshot = this.providerState.rawItems.find((item) => item.id === configId);
    if (snapshot === undefined) {
      return this.actionFailure('The provider configuration was not found.');
    }
    const config = providerConfigFromSnapshot(snapshot);
    config.enabled = enabled;
    return this.saveProvider(config);
  }

  async removeProvider(configId: string): Promise<LlmActionResult> {
    if (this.disposed) return this.actionFailure(LLM_PROVIDER_REMOVE_FAILED);
    const settings = this.connection.settings;
    if (settings === null || !this.connected) return this.actionFailure(LLM_NOT_CONNECTED_ERROR);
    runInAction(() => {
      this.providerActionError = null;
    });
    try {
      await settings.removeProviderConfig(configId);
      this.providerState.localSecretPresence.delete(configId);
      this.providerState.lastNonEmptyCatalogs.delete(configId);
      this.bumpLocalState();
      return { ok: true };
    } catch (error) {
      const message = this.safeOperationError(error, LLM_PROVIDER_REMOVE_FAILED);
      runInAction(() => {
        this.providerActionError = message;
      });
      return { ok: false, message };
    }
  }

  async setProviderSecret(configId: string, key: string, value: string): Promise<LlmActionResult> {
    if (this.disposed) return this.actionFailure(LLM_PROVIDER_SECRET_FAILED);
    if (!nonBlank(configId, LLM_ID_MAX_LENGTH)) {
      return this.secretFailure('Choose a provider before storing a secret.');
    }
    if (!nonBlank(key, 64)) {
      return this.secretFailure('Secret field is malformed.');
    }
    if (value.length === 0 || value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
      return this.secretFailure('Enter a secret value within the allowed length.');
    }
    const settings = this.connection.settings;
    if (settings === null || !this.connected) return this.secretFailure(LLM_NOT_CONNECTED_ERROR);
    runInAction(() => {
      this.secretSaving = true;
      this.secretError = null;
    });
    try {
      const result = await settings.setSecret('provider', configId, key, value);
      runInAction(() => {
        this.secretSaving = false;
        this.secretError = null;
      });
      this.setLocalSecretPresence(configId, result.presence);
      return { ok: true };
    } catch (error) {
      const message = this.safeOperationError(error, LLM_PROVIDER_SECRET_FAILED);
      runInAction(() => {
        this.secretSaving = false;
        this.secretError = message;
      });
      return { ok: false, message };
    }
  }

  async clearProviderSecret(configId: string, key: string): Promise<LlmActionResult> {
    if (this.disposed) return this.actionFailure(LLM_PROVIDER_SECRET_FAILED);
    if (!nonBlank(configId, LLM_ID_MAX_LENGTH) || !nonBlank(key, 64)) {
      return this.secretFailure('Secret field is malformed.');
    }
    const settings = this.connection.settings;
    if (settings === null || !this.connected) return this.secretFailure(LLM_NOT_CONNECTED_ERROR);
    runInAction(() => {
      this.secretSaving = true;
      this.secretError = null;
    });
    try {
      const result = await settings.clearSecret('provider', configId, key);
      runInAction(() => {
        this.secretSaving = false;
        this.secretError = null;
      });
      this.setLocalSecretPresence(configId, result.presence);
      return { ok: true };
    } catch (error) {
      const message = this.safeOperationError(error, LLM_PROVIDER_SECRET_FAILED);
      runInAction(() => {
        this.secretSaving = false;
        this.secretError = message;
      });
      return { ok: false, message };
    }
  }

  async setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<LlmProviderMutationResult> {
    if (this.disposed) return this.failure(LLM_PROVIDER_MODELS_FAILED);
    const controller = this.connection.controller;
    if (controller === null || !this.connected) {
      return this.actionFailure(LLM_NOT_CONNECTED_ERROR);
    }
    const modelError = this.validateModelCuration(configId, models);
    if (modelError !== null) {
      runInAction(() => {
        this.providerActionError = modelError.message;
        this.providerFieldErrors = modelError.fieldErrors;
      });
      return { ok: false, message: modelError.message, fieldErrors: modelError.fieldErrors };
    }
    const snapshot = this.providerState.rawItems.find((item) => item.id === configId);
    if (snapshot === undefined) {
      return this.actionFailure('The provider configuration was not found.');
    }
    const config = providerConfigFromSnapshot(snapshot);
    config.models = {
      manual: models.manual.map((entry) => ({ ...entry })),
      hidden: [...models.hidden],
    };
    const validation = this.validateProviderConfig(config);
    if (!validation.ok) {
      runInAction(() => {
        this.providerActionError = 'Check the highlighted fields and try again.';
        this.providerFieldErrors = validation.fieldErrors;
      });
      return {
        ok: false,
        message: 'Check the highlighted fields and try again.',
        fieldErrors: validation.fieldErrors,
      };
    }
    try {
      const result = await controller.setProviderModels(configId, models);
      runInAction(() => {
        this.providerActionError = null;
        this.providerFieldErrors = EMPTY_FIELD_ERRORS;
      });
      this.bumpLocalState();
      return { ok: true, snapshot: result };
    } catch (error) {
      const mapped = this.mapMutationError(error, LLM_PROVIDER_MODELS_FAILED);
      runInAction(() => {
        this.providerActionError = mapped.message;
        this.providerFieldErrors = mapped.fieldErrors;
      });
      return { ok: false, message: mapped.message, fieldErrors: mapped.fieldErrors };
    }
  }

  private validateModelCuration(
    configId: string,
    models: ProviderModelCuration,
  ): { readonly message: string; readonly fieldErrors: Readonly<Record<string, string>> } | null {
    const snapshot = this.providerState.rawItems.find((item) => item.id === configId);
    if (snapshot === undefined) return null;
    if (!Array.isArray(models.manual) || !Array.isArray(models.hidden)) {
      return {
        message: 'Model curation is malformed.',
        fieldErrors: { models: 'Model curation is malformed.' },
      };
    }
    if (models.manual.length > LLM_MANUAL_MODELS_MAX_COUNT) {
      return {
        message: `Use at most ${LLM_MANUAL_MODELS_MAX_COUNT} manual models.`,
        fieldErrors: {
          'models.manual': `Use at most ${LLM_MANUAL_MODELS_MAX_COUNT} manual models.`,
        },
      };
    }
    if (models.hidden.length > LLM_HIDDEN_MODELS_MAX_COUNT) {
      return {
        message: `Hide at most ${LLM_HIDDEN_MODELS_MAX_COUNT} models.`,
        fieldErrors: { 'models.hidden': `Hide at most ${LLM_HIDDEN_MODELS_MAX_COUNT} models.` },
      };
    }
    for (let index = 0; index < models.manual.length; index += 1) {
      const entry = models.manual[index];
      if (!isRecord(entry) || !nonBlank(entry.id, LLM_MODEL_ID_MAX_LENGTH)) {
        const message = 'Enter a model id.';
        return { message, fieldErrors: { [`models.manual.${index}.id`]: message } };
      }
    }
    for (let index = 0; index < models.hidden.length; index += 1) {
      const id = models.hidden[index];
      if (!nonBlank(id, LLM_MODEL_ID_MAX_LENGTH)) {
        const message = 'Hidden model id is malformed.';
        return { message, fieldErrors: { [`models.hidden.${index}`]: message } };
      }
      const defaultModel = snapshot.settings.model;
      if (typeof defaultModel === 'string' && id === defaultModel) {
        const message = 'The default model cannot be hidden.';
        return { message, fieldErrors: { [`models.hidden.${index}`]: message } };
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Default routing
  // -------------------------------------------------------------------------

  async saveRouting(routing: RoutingConfig | null): Promise<LlmActionResult> {
    if (this.disposed) return this.actionFailure(LLM_ROUTING_SAVE_FAILED);
    if (this.routingSaving) return this.actionFailure(LLM_PROVIDER_BUSY_ERROR);
    const fieldErrors = validateRoutingInput(routing);
    if (Object.keys(fieldErrors).length > 0) {
      const message = 'Check the route fields and try again.';
      runInAction(() => {
        this.routingError = message;
        this.providerFieldErrors = fieldErrors;
      });
      return { ok: false, message };
    }
    const settings = this.connection.settings;
    if (settings === null || !this.connected) {
      return this.routingFailure(LLM_NOT_CONNECTED_ERROR);
    }
    runInAction(() => {
      this.routingSaving = true;
      this.routingError = null;
      this.providerFieldErrors = EMPTY_FIELD_ERRORS;
    });
    try {
      const result = await settings.setRouting(routing);
      runInAction(() => {
        this.routingSaving = false;
        this.routing = result.routing;
        this.routingError = null;
      });
      this.bumpLocalState();
      return { ok: true };
    } catch (error) {
      const mapped = this.mapMutationError(error, LLM_ROUTING_SAVE_FAILED);
      runInAction(() => {
        this.routingSaving = false;
        this.routingError = mapped.message;
        this.providerFieldErrors = mapped.fieldErrors;
      });
      return { ok: false, message: mapped.message };
    }
  }

  async setDefaultRoute(route: Route): Promise<LlmActionResult> {
    const current = this.routing;
    const next: RoutingConfig =
      current === null
        ? { defaultRoute: route, purposes: {} }
        : {
            defaultRoute: route,
            purposes: current.purposes,
            ...(current.spendingCap !== undefined ? { spendingCap: current.spendingCap } : {}),
          };
    return this.saveRouting(next);
  }

  // -------------------------------------------------------------------------
  // Explicit chat caller grant
  // -------------------------------------------------------------------------

  async allowChat(): Promise<LlmActionResult> {
    if (this.disposed) return this.actionFailure(LLM_GRANT_FAILED);
    if (this.chatGrantBusy) return this.actionFailure(LLM_PROVIDER_BUSY_ERROR);
    const settings = this.connection.settings;
    if (settings === null || !this.connected) {
      return this.grantFailure(LLM_NOT_CONNECTED_ERROR);
    }
    runInAction(() => {
      this.chatGrantBusy = true;
      this.chatGrantError = null;
    });
    try {
      await settings.setGrant({
        target: 'caller',
        callerId: LLM_CHAT_CALLER_ID,
        grants: [...LLM_CHAT_GRANT_GRANTS],
      });
      runInAction(() => {
        this.chatGrantBusy = false;
        this.chatGrantError = null;
        this.chatAccess = 'allowed';
      });
      return { ok: true };
    } catch (error) {
      const message = this.safeOperationError(error, LLM_GRANT_FAILED);
      runInAction(() => {
        this.chatGrantBusy = false;
        this.chatGrantError = message;
      });
      return { ok: false, message };
    }
  }

  /** Called by the chat source when the daemon refuses submission for missing access. */
  reportChatUnauthorized(): void {
    if (this.disposed) return;
    runInAction(() => {
      this.chatAccess = 'missing';
    });
  }

  clearProviderFeedback(): void {
    runInAction(() => {
      this.providerActionError = null;
      this.providerFieldErrors = EMPTY_FIELD_ERRORS;
    });
  }

  clearRoutingError(): void {
    runInAction(() => {
      this.routingError = null;
    });
  }

  clearSecretError(): void {
    runInAction(() => {
      this.secretError = null;
    });
  }

  clearChatGrantError(): void {
    runInAction(() => {
      this.chatGrantError = null;
    });
  }

  // -------------------------------------------------------------------------
  // Connection synchronization
  // -------------------------------------------------------------------------

  private syncConnection(): void {
    if (this.disposed) return;
    const clearEpoch = this.connection.clearEpoch;
    const scopeKey = this.connection.scopeKey;
    const epochChanged = clearEpoch !== this.lastClearEpoch;
    const scopeChanged =
      scopeKey !== null && this.lastScopeKey !== null && scopeKey !== this.lastScopeKey;
    this.lastClearEpoch = clearEpoch;
    this.lastScopeKey = scopeKey;
    if (epochChanged || scopeChanged) this.clearCatalogState();

    const generation = this.connection.sessionGeneration;
    if (generation !== this.subscribedGeneration) {
      this.unsubscribeSession();
      this.subscribedGeneration = generation;
      this.attachSession();
    } else if (this.connection.stores !== null && this.sessionUnsubs.length === 0) {
      this.attachSession();
    }

    runInAction(() => {
      this.connectionStatus = this.connection.status;
      this.connectionError = this.connection.error;
      this.desktop = this.connection.desktop;
      this.daemonId = this.connection.daemonId;
      this.localState.set(this.localState.get() + 1);
    });

    const controller = this.connection.controller;
    if (
      controller !== null &&
      !this.providerTypesLoaded &&
      !this.providerTypesLoading &&
      this.providerTypesPromise === null
    ) {
      void this.loadProviderTypes();
    } else if (
      controller !== null &&
      this.connected &&
      this.providerTypesLoaded &&
      this.providerTypesFromCache &&
      !this.providerTypesLoading &&
      this.providerTypesPromise === null
    ) {
      void this.loadProviderTypes(true);
    }
  }

  private attachSession(): void {
    const stores = this.connection.stores;
    const controller = this.connection.controller;
    if (stores === null || controller === null) return;
    try {
      this.sessionUnsubs.push(stores.providers.subscribe(() => this.syncProvidersFromStore()));
      this.sessionUnsubs.push(stores.routing.subscribe(() => this.syncRoutingFromStore()));
      this.sessionUnsubs.push(stores.recovery.subscribe(() => this.syncRecoveryFromStore()));
      this.sessionUnsubs.push(controller.subscribe(() => this.bumpLocalState()));
    } catch (error) {
      runInAction(() => {
        this.connectionError = this.safeErrorMessage(error, LLM_PROVIDER_REFRESH_FAILED);
      });
      return;
    }
    this.syncProvidersFromStore();
    this.syncRoutingFromStore();
    this.syncRecoveryFromStore();
    this.bumpLocalState();
  }

  private unsubscribeSession(): void {
    const unsubs = this.sessionUnsubs.splice(0);
    for (const unsubscribe of unsubs) {
      try {
        unsubscribe();
      } catch {
        // A retired store listener must not block cleanup.
      }
    }
  }

  private syncProvidersFromStore(): void {
    if (this.disposed) return;
    const store = this.connection.stores?.providers;
    if (store === undefined) return;
    const snapshot = store.getSnapshot();
    const status = snapshot.status;
    const errorText =
      snapshot.error === null
        ? null
        : (this.safeDiagnostic(snapshot.error.message) ?? LLM_PROVIDER_REFRESH_FAILED);
    runInAction(() => {
      this.catalogSyncStatus = status;
      this.catalogStoreError = errorText;
      if (snapshot.data !== null) {
        this.applyProviderItems(snapshot.data.items, status);
      }
      this.localState.set(this.localState.get() + 1);
    });
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- preserves last non-empty catalogs
  private applyProviderItems(
    items: readonly ProviderConfigSnapshot[],
    storeStatus: SyncStatus,
  ): void {
    const controller = this.connection.controller;
    const previous = this.providerState;
    const effective = new Map<string, ProviderConfigSnapshot>();
    const lastNonEmpty = previous.lastNonEmptyCatalogs;
    const secretPresence = new Map(previous.localSecretPresence);
    const seen = new Set<string>();
    for (const item of items) {
      seen.add(item.id);
      let catalog = item.catalog;
      const last = lastNonEmpty.get(item.id);
      const controllerBusy = controller?.getView(item.id)?.busy === true;
      const freshEmpty =
        item.catalog.models.length === 0 &&
        item.catalog.stale !== true &&
        item.catalog.fetchedAt !== undefined &&
        !controllerBusy &&
        item.status.state === 'ready' &&
        storeStatus === 'ready';
      if (item.catalog.models.length > 0) {
        lastNonEmpty.set(item.id, { ...item.catalog, models: [...item.catalog.models] });
      } else if (freshEmpty) {
        lastNonEmpty.delete(item.id);
      } else if (last !== undefined && last.models.length > 0) {
        catalog = {
          ...item.catalog,
          models: [...last.models],
          ...(item.catalog.fetchedAt === undefined && last.fetchedAt !== undefined
            ? { fetchedAt: last.fetchedAt }
            : {}),
          stale: true,
        };
      }
      effective.set(item.id, { ...item, catalog });
      const override = secretPresence.get(item.id);
      if (override !== undefined) {
        const keys = new Set([...Object.keys(override), ...Object.keys(item.secretPresence)]);
        let same = true;
        for (const key of keys) {
          if ((override[key] ?? false) !== (item.secretPresence[key] ?? false)) {
            same = false;
            break;
          }
        }
        if (same) secretPresence.delete(item.id);
      }
    }
    for (const id of Array.from(lastNonEmpty.keys())) {
      if (!seen.has(id)) lastNonEmpty.delete(id);
    }
    for (const id of Array.from(secretPresence.keys())) {
      if (!seen.has(id)) secretPresence.delete(id);
    }
    this.providerState = {
      rawItems: items,
      effective,
      lastNonEmptyCatalogs: lastNonEmpty,
      localSecretPresence: secretPresence,
    };
  }

  private syncRoutingFromStore(): void {
    if (this.disposed) return;
    const store = this.connection.stores?.routing;
    if (store === undefined) return;
    const snapshot = store.getSnapshot();
    if (snapshot.data === null) return;
    const next = snapshot.data.items[0] ?? null;
    runInAction(() => {
      this.routing = next;
      this.localState.set(this.localState.get() + 1);
    });
  }

  private syncRecoveryFromStore(): void {
    if (this.disposed) return;
    const store = this.connection.stores?.recovery;
    if (store === undefined) return;
    const snapshot = store.getSnapshot();
    if (snapshot.data === null) return;
    const next = snapshot.data.items[0] ?? null;
    runInAction(() => {
      this.recovery = next;
      this.localState.set(this.localState.get() + 1);
    });
  }

  private clearCatalogState(): void {
    this.providerState = emptyProviderState();
    runInAction(() => {
      this.providerTypes = EMPTY_PROVIDER_TYPES;
      this.providerTypesLoaded = false;
      this.providerTypesFromCache = false;
      this.providerTypesLoading = false;
      this.providerTypesError = null;
      this.routing = null;
      this.routingSaving = false;
      this.routingError = null;
      this.recovery = null;
      this.catalogSyncStatus = 'loading';
      this.catalogStoreError = null;
      this.providerSaving = false;
      this.providerActionError = null;
      this.providerFieldErrors = EMPTY_FIELD_ERRORS;
      this.secretSaving = false;
      this.secretError = null;
      this.chatAccess = 'unknown';
      this.chatGrantBusy = false;
      this.chatGrantError = null;
      this.localState.set(this.localState.get() + 1);
    });
  }

  private setLocalSecretPresence(configId: string, presence: Record<string, boolean>): void {
    this.providerState.localSecretPresence.set(configId, { ...presence });
    this.bumpLocalState();
  }

  private bumpLocalState(): void {
    runInAction(() => {
      this.localState.set(this.localState.get() + 1);
    });
  }

  private safeErrorMessage(error: unknown, fallback: string): string {
    return this.safeOperationError(error, fallback);
  }

  private safeOperationError(error: unknown, fallback: string): string {
    if (error instanceof LlmSettingsError) {
      const redacted = this.connection.redact(error.envelope.message);
      return sanitizeLlmDiagnostic(redacted) ?? fallback;
    }
    if (error instanceof SyncRpcError) return fallback;
    return fallback;
  }

  private safeProbeErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof LlmSettingsError) return this.safeProbeCode(error.envelope.code, fallback);
    if (error instanceof SyncRpcError) {
      return error.envelope.code === 'unauthorized'
        ? 'Authentication failed. Check the access token.'
        : fallback;
    }
    return fallback;
  }

  private safeProbeError(error: ProviderCatalogError): string {
    return this.safeProbeCode(error.code, LLM_PROVIDER_REFRESH_FAILED);
  }

  private safeProbeCode(code: string, fallback: string): string {
    switch (code) {
      case 'unauthorized':
        return 'Authentication failed. Check the access token.';
      case 'unsupported':
        return 'The daemon protocol is not compatible with this app.';
      case 'timeout':
      case 'llm_timeout':
        return 'The provider refresh timed out.';
      case 'llm_auth_failed':
        return 'Provider authentication failed.';
      case 'not_found':
        return 'The provider configuration was not found.';
      case 'provider_not_configured':
        return 'The provider configuration is missing.';
      case 'provider_config_invalid':
        return 'The provider configuration is invalid.';
      default:
        return fallback;
    }
  }

  private safeDiagnostic(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const redacted = this.connection.redact(value);
    return sanitizeLlmDiagnostic(redacted);
  }

  private sanitizeSnapshot(snapshot: ProviderConfigSnapshot): ProviderConfigSnapshot {
    const secretKeys = new Set(Object.keys(snapshot.secretPresence));
    const settings: ProviderConfigSnapshot['settings'] = {};
    for (const [key, value] of Object.entries(snapshot.settings)) {
      if (secretKeys.has(key)) continue;
      if (isSecretSettingKey(key)) continue;
      settings[key] = value;
    }
    const statusDiagnostic = this.safeDiagnostic(snapshot.status.diagnostic);
    const diagnostic = this.safeDiagnostic(snapshot.diagnostic);
    const models = snapshot.catalog.models.map((model) => {
      const label = this.safeDiagnostic(model.label) ?? model.id;
      const thinkingOptions = model.thinkingOptions?.map(
        (option) => this.safeDiagnostic(option) ?? option,
      );
      return {
        ...model,
        label,
        ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
      };
    });
    const copy = {
      ...snapshot,
      settings,
      status: {
        state: snapshot.status.state,
        ...(statusDiagnostic !== null ? { diagnostic: statusDiagnostic } : {}),
      },
      catalog: { ...snapshot.catalog, models },
    } as ProviderConfigSnapshot & { diagnostic?: string };
    if (diagnostic === null) delete copy.diagnostic;
    else copy.diagnostic = diagnostic;
    return copy;
  }

  private mapMutationError(
    error: unknown,
    fallback: string,
  ): { readonly message: string; readonly fieldErrors: Readonly<Record<string, string>> } {
    const message = this.safeOperationError(error, fallback);
    const fieldErrors: Record<string, string> = {};
    if (error instanceof LlmSettingsError) {
      const envelope = error.envelope;
      const field = envelope.details?.field;
      if (typeof field === 'string' && field.length > 0) fieldErrors[field] = message;
      if (
        envelope.details?.path !== undefined &&
        typeof envelope.details.path === 'string' &&
        envelope.details.path.length > 0 &&
        Object.keys(fieldErrors).length === 0
      ) {
        fieldErrors[envelope.details.path] = message;
      }
    }
    return { message, fieldErrors };
  }

  private failure(message: string): LlmProviderMutationResult {
    return { ok: false, message, fieldErrors: EMPTY_FIELD_ERRORS };
  }

  private actionFailure(message: string): LlmProviderMutationResult {
    runInAction(() => {
      this.providerActionError = message;
      this.providerFieldErrors = EMPTY_FIELD_ERRORS;
    });
    return this.failure(message);
  }

  private secretFailure(message: string): LlmActionResult {
    runInAction(() => {
      this.secretError = message;
    });
    return { ok: false, message };
  }

  private routingFailure(message: string): LlmActionResult {
    runInAction(() => {
      this.routingError = message;
    });
    return { ok: false, message };
  }

  private grantFailure(message: string): LlmActionResult {
    runInAction(() => {
      this.chatGrantError = message;
    });
    return { ok: false, message };
  }
}

export interface LlmModelContextValue {
  readonly model: LlmSettingsModel;
  readonly connection: LlmConnectionHandle;
}

export function createLlmConnectionModel(
  sharedHost: SharedHostSource | undefined,
  options: {
    readonly storage?: AsyncKeyValueStorage;
    readonly now?: () => number;
    readonly freshnessWindowMs?: number;
    readonly onError?: (error: unknown, context: string) => void;
    readonly canChangeConnection?: () => boolean;
  } = {},
): LlmModelContextValue {
  const connection = new LlmConnection({
    ...(sharedHost !== undefined ? { sharedHost } : {}),
    ...(options.storage !== undefined ? { storage: options.storage } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.freshnessWindowMs !== undefined
      ? { freshnessWindowMs: options.freshnessWindowMs }
      : {}),
    ...(options.onError ? { onError: options.onError } : {}),
    ...(options.canChangeConnection ? { canChangeConnection: options.canChangeConnection } : {}),
  });
  const model = new LlmSettingsModel(connection, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.freshnessWindowMs !== undefined
      ? { freshnessWindowMs: options.freshnessWindowMs }
      : {}),
  });
  return { model, connection };
}
