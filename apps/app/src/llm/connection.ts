// New file (not derived from Paseo): one LLM settings connection per window. Desktop builds
// borrow the shell-owned host bridge; web/native builds use an explicit session-only endpoint.

import {
  createLlmProviderSyncPersistence,
  createLlmSettingsClient,
  createProviderCatalogController,
  createProviderTypesCache,
  openChatSessionsStream,
  openChatTranscriptStream,
  openLlmSyncStores,
  openTaskContentStream,
  type AsyncKeyValueStorage,
  type ChatHistoryStream,
  type LlmSettingsClient,
  type ManagedSyncPersistence,
  type ProviderCatalogController,
  type ProviderRefreshBackoff,
  type ProviderTypesCache,
  type TaskContentStream,
} from '@ophinion/client/llm';
import {
  SyncedStoreRegistry,
  SyncRpcError,
  createDaemonMemoryPersistence,
  type CollectionState,
  type SyncHost,
  type SyncStore,
  type SyncSubscription,
} from '@ophinion/client/sync';
import { WebSocketSyncHost, type WebSocketSyncHostStatus } from '@ophinion/client/transport';
import type {
  ChatSessionsSnapshot,
  ChatTranscriptSnapshot,
  LlmRecoveryStatus,
  ProviderConfigSnapshot,
  RoutingConfig,
} from '@ophinion/protocol/llm';
import { sanitizeLlmDiagnostic, validateLlmConnection } from './validation';
import {
  forgetRememberedDaemonId,
  readRememberedDaemonId,
  rememberDaemonId,
} from './daemon-identity';
import type { SharedHostSource } from '../learning/connection-source';

export type LlmConnectionStatus =
  'disconnected' | 'connecting' | 'ready' | 'reconnecting' | 'error';

export type LlmSettingsCommands = Pick<
  LlmSettingsClient,
  | 'setProviderConfig'
  | 'setProviderModels'
  | 'getProviderTypes'
  | 'removeProviderConfig'
  | 'setSecret'
  | 'clearSecret'
  | 'testProvider'
  | 'refreshCatalog'
  | 'setRouting'
  | 'setGrant'
  | 'submitTask'
  | 'getTask'
  | 'cancelTask'
>;

/** Stable for one registry generation, unavailable while disconnected or hydrating a cache. */
export interface ChatHistoryConnection {
  readonly identity: string;
  readonly settings: Pick<
    LlmSettingsClient,
    | 'updateChatSession'
    | 'forkChatSession'
    | 'deleteChatSession'
    | 'submitProgramGeneration'
    | 'getProgramGeneration'
    | 'listProgramGenerations'
    | 'cancelProgramGeneration'
    | 'applyProgramGeneration'
    | 'rejectProgramGeneration'
    | 'studyAction'
    | 'exerciseAction'
    | 'getActiveStudyStep'
    | 'tutorProgramAction'
    | 'getTutorAccess'
    | 'setTutorAccess'
  >;
  openSessions(): ChatHistoryStream<ChatSessionsSnapshot>;
  openTranscript(sessionId: string): ChatHistoryStream<ChatTranscriptSnapshot>;
}

export interface LlmSessionStores {
  readonly providers: SyncStore<CollectionState<ProviderConfigSnapshot, null>>;
  readonly routing: SyncStore<CollectionState<RoutingConfig, null>>;
  readonly recovery: SyncStore<CollectionState<LlmRecoveryStatus, null>>;
}

export interface LlmConnectionHandle {
  readonly status: LlmConnectionStatus;
  readonly error: string | null;
  readonly desktop: boolean;
  readonly daemonId: string | null;
  readonly scopeKey: string | null;
  readonly clearEpoch: number;
  /** True while the remembered daemon identity is being read for cold-start hydration. */
  readonly cacheRestoring?: boolean;
  readonly sessionGeneration: number;
  readonly stores: LlmSessionStores | null;
  readonly controller: ProviderCatalogController | null;
  readonly settings: LlmSettingsCommands | null;
  readonly chatHistory?: ChatHistoryConnection | null;
  readonly isConnected: boolean;
  /** Direct session host while connected or reconnecting; desktop callers use the shared host. */
  readonly syncHost?: WebSocketSyncHost | null;
  /** Assignable guard: returns false while a learning write must block endpoint changes. */
  canChangeConnection?: (() => boolean) | undefined;
  /** Opens the ephemeral live content stream for one daemon task when connected. */
  openTaskContent?(taskId: string): TaskContentStream | null;
  addChangeListener(listener: () => void): () => void;
  startShared(): void;
  connect(endpoint: string, token: string): void;
  disconnect(): void;
  dispose(): void;
  redact(text: string): string;
}

export interface LlmConnectionOptions {
  /** Borrowed shell-owned host source for desktop builds; omitted for explicit connections. */
  readonly sharedHost?: SharedHostSource;
  /** Injected persistent storage for the daemon-scoped provider cache. */
  readonly storage?: AsyncKeyValueStorage;
  readonly now?: () => number;
  readonly freshnessWindowMs?: number;
  readonly backoff?: ProviderRefreshBackoff;
  readonly onError?: (error: unknown, context: string) => void;
  readonly createHost?: (
    options: ConstructorParameters<typeof WebSocketSyncHost>[0],
  ) => WebSocketSyncHost;
  /** Refuses endpoint changes while a learning write is pending. */
  readonly canChangeConnection?: () => boolean;
}

interface InternalSession {
  readonly generation: number;
  readonly daemonId: string | null;
  readonly host: SyncHost;
  readonly ownedHost: boolean;
  readonly shared: boolean;
  readonly offline: boolean;
  readonly registry: SyncedStoreRegistry;
  readonly stores: LlmSessionStores;
  readonly settings: LlmSettingsClient;
  readonly chatHistory: ChatHistoryConnection;
  readonly controller: ProviderCatalogController;
  readonly providerTypesCache: ProviderTypesCache | null;
  readonly token: string;
  disposed: boolean;
  hostConnected: boolean;
  everReady: boolean;
  fatalError: string | null;
}

const AUTH_ERROR = 'Authentication failed. Check the access token.';
const UNSUPPORTED_ERROR = 'The daemon protocol is not compatible with this app.';
const UNREACHABLE_ERROR =
  "Could not reach the daemon at that endpoint. Check the address and that the daemon accepts this app's origin.";
const CLOSED_ERROR = 'The connection to the daemon closed. Reconnect to continue.';
const DESKTOP_DAEMON_UNAVAILABLE_ERROR = 'The local daemon is not available.';
const DESKTOP_CONNECTION_UNAVAILABLE_ERROR = 'The desktop daemon connection is not available.';
const DESKTOP_EXPLICIT_CONNECT_ERROR =
  'The desktop build uses the local daemon connection instead of an endpoint.';

// Offline sessions hydrate the persisted provider cache without a transport: subscriptions never
// send requests and commands stay gated by `isConnected`.
const OFFLINE_SYNC_HOST: SyncHost = {
  request() {
    return Promise.reject(
      new SyncRpcError({
        code: 'unavailable',
        message: 'Not connected to the daemon',
        retryable: true,
      }),
    );
  },
  observe<T extends { subscriptionId?: string }>(): SyncSubscription<T> {
    return {
      subscriptionId: null,
      subscribe: () => () => {},
      release: () => {},
    };
  },
};

function safeEnvelopeMessage(envelope: { code: string; message: string }, token: string): string {
  if (envelope.code === 'unauthorized') return AUTH_ERROR;
  if (envelope.code === 'unsupported') return UNSUPPORTED_ERROR;
  return sanitizeLlmDiagnostic(envelope.message, token, 240) ?? CLOSED_ERROR;
}

export class LlmConnection implements LlmConnectionHandle {
  private currentStatus: LlmConnectionStatus;
  private currentError: string | null = null;
  private session: InternalSession | null = null;
  private disposed = false;
  private rememberedDaemonId: string | null = null;
  private restoringCache = false;
  private readonly sharedSource: SharedHostSource | null;
  private readonly storage: AsyncKeyValueStorage | undefined;
  private readonly now: (() => number) | undefined;
  private readonly freshnessWindowMs: number | undefined;
  private readonly backoff: ProviderRefreshBackoff | undefined;
  private readonly onError: ((error: unknown, context: string) => void) | undefined;
  private readonly hostFactory:
    ((options: ConstructorParameters<typeof WebSocketSyncHost>[0]) => WebSocketSyncHost) | null;
  canChangeConnection: (() => boolean) | undefined;
  private readonly listeners = new Set<() => void>();
  private generationCounter = 0;
  private clearEpochValue = 0;
  private sharedActive = false;
  private unsubscribeShared: (() => void) | null = null;
  private sharedHostTracked: WebSocketSyncHost | null = null;
  private unsubscribeSharedHostStatus: (() => void) | null = null;
  private directHost: WebSocketSyncHost | null = null;
  private unsubscribeDirectHostStatus: (() => void) | null = null;
  private directToken = '';
  private directEverReady = false;

  constructor(options: LlmConnectionOptions = {}) {
    this.sharedSource = options.sharedHost ?? null;
    this.storage = options.storage;
    this.now = options.now;
    this.freshnessWindowMs = options.freshnessWindowMs;
    this.backoff = options.backoff;
    this.onError = options.onError;
    this.hostFactory = options.createHost ?? null;
    this.canChangeConnection = options.canChangeConnection;
    this.currentStatus = this.desktop ? 'connecting' : 'disconnected';
    this.restoringCache = this.storage !== undefined;
    if (this.storage !== undefined) void this.restoreRememberedCache();
  }

  get status(): LlmConnectionStatus {
    return this.currentStatus;
  }

  get error(): string | null {
    return this.currentError;
  }

  get desktop(): boolean {
    return this.sharedSource?.isDesktop === true;
  }

  get daemonId(): string | null {
    return this.session?.daemonId ?? null;
  }

  get scopeKey(): string | null {
    const session = this.session;
    if (session === null) return null;
    return session.daemonId !== null
      ? `daemon:${session.daemonId}`
      : `memory:${session.generation}`;
  }

  get clearEpoch(): number {
    return this.clearEpochValue;
  }

  get cacheRestoring(): boolean {
    return this.restoringCache;
  }

  get sessionGeneration(): number {
    return this.session?.generation ?? 0;
  }

  get stores(): LlmSessionStores | null {
    return this.session?.stores ?? null;
  }

  get controller(): ProviderCatalogController | null {
    return this.session?.controller ?? null;
  }

  get settings(): LlmSettingsCommands | null {
    return this.session?.settings ?? null;
  }

  get chatHistory(): ChatHistoryConnection | null {
    return this.isConnected && this.session && !this.session.offline
      ? this.session.chatHistory
      : null;
  }

  get isConnected(): boolean {
    return this.currentStatus === 'ready' && this.session !== null && !this.session.disposed;
  }

  /** Direct session host while connected or reconnecting; desktop callers use the shared host. */
  get syncHost(): WebSocketSyncHost | null {
    if (this.currentStatus !== 'ready' && this.currentStatus !== 'reconnecting') return null;
    return this.directHost;
  }

  openTaskContent(taskId: string): TaskContentStream | null {
    const session = this.session;
    if (session === null || session.disposed || session.offline || !this.isConnected) {
      return null;
    }
    try {
      return openTaskContentStream(session.registry, taskId);
    } catch {
      return null;
    }
  }

  addChangeListener(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  startShared(): void {
    const source = this.sharedSource;
    if (source === null || !source.isDesktop) return;
    if (this.sharedActive) {
      this.applySharedSource();
      return;
    }
    this.sharedActive = true;
    try {
      this.unsubscribeShared = source.addConnectionListener(() => {
        if (this.sharedActive) this.applySharedSource();
      });
    } catch {
      this.sharedActive = false;
      this.unsubscribeShared = null;
      return;
    }
    this.applySharedSource();
  }

  connect(endpoint: string, token: string): void {
    this.assertCanChangeConnection();
    if (this.desktop) {
      this.resetPreservingOffline();
      this.updateStatus('error', DESKTOP_EXPLICIT_CONNECT_ERROR, true);
      return;
    }
    this.stopShared();
    this.resetPreservingOffline();
    const validation = validateLlmConnection(endpoint, token);
    if (!validation.ok) {
      this.updateStatus('error', validation.message, true);
      return;
    }
    this.directToken = validation.value.token;
    this.updateStatus('connecting', null, true);
    let host: WebSocketSyncHost | null = null;
    try {
      const hostOptions: ConstructorParameters<typeof WebSocketSyncHost>[0] = {
        url: validation.value.endpoint,
        token: validation.value.token,
        onError: (error, context) => {
          if (host !== null) this.handleHostError(host, error, context);
        },
      };
      host = this.hostFactory ? this.hostFactory(hostOptions) : new WebSocketSyncHost(hostOptions);
    } catch (error) {
      this.directToken = '';
      this.updateStatus('error', this.scrubMessage(error, UNREACHABLE_ERROR), true);
      return;
    }
    this.directHost = host;
    this.unsubscribeDirectHostStatus = host.addStatusListener((status) => {
      if (this.directHost === host) this.handleDirectHostStatus(host, status);
    });
    if (host.status !== 'connecting') this.handleDirectHostStatus(host, host.status);
  }

  disconnect(): void {
    if (!this.disposed) this.assertCanChangeConnection();
    this.stopShared();
    this.resetForNewConnection();
    this.updateStatus('disconnected', null, true);
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
  }

  redact(text: string): string {
    const token = this.session?.token ?? this.directToken;
    return sanitizeLlmDiagnostic(text, token, 240) ?? '';
  }

  private assertCanChangeConnection(): void {
    if (this.canChangeConnection?.() === false) {
      throw new Error('Wait for the pending save to finish before disconnecting.');
    }
  }

  private resetForNewConnection(): void {
    this.clearEpochValue += 1;
    this.teardownSession();
    this.detachDirectHost();
    this.directToken = '';
    this.directEverReady = false;
  }

  /** Drops the live transport but keeps the remembered daemon cache visible while reconnecting. */
  private resetPreservingOffline(): void {
    const previous = this.session;
    const remembered = this.rememberedDaemonId;
    this.detachDirectHost();
    this.directToken = '';
    this.directEverReady = false;
    if (
      previous !== null &&
      previous.offline &&
      remembered !== null &&
      previous.daemonId === remembered
    ) {
      return;
    }
    this.teardownSession(previous);
    if (remembered === null) {
      if (previous !== null) this.clearEpochValue += 1;
      return;
    }
    if (previous !== null && previous.daemonId !== remembered) this.clearEpochValue += 1;
    this.installOfflineSession(remembered);
  }

  private async restoreRememberedCache(): Promise<void> {
    const storage = this.storage;
    if (storage === undefined) return;
    try {
      const daemonId = await readRememberedDaemonId(storage, this.onError);
      if (this.disposed || daemonId === null) return;
      const current = this.session;
      if (current !== null && !current.offline) return;
      if (this.rememberedDaemonId !== null && this.rememberedDaemonId !== daemonId) return;
      this.rememberedDaemonId = daemonId;
      this.installOfflineSession(daemonId);
    } catch (error) {
      this.onError?.(error, 'llm cache restore');
    } finally {
      if (!this.disposed) {
        this.restoringCache = false;
        this.notify();
      }
    }
  }

  private recordDaemonIdentity(daemonId: string | null): void {
    const storage = this.storage;
    if (storage === undefined) return;
    if (daemonId === null) {
      if (this.rememberedDaemonId === null) return;
      this.rememberedDaemonId = null;
      void forgetRememberedDaemonId(storage, this.onError);
      return;
    }
    if (this.rememberedDaemonId === daemonId) return;
    this.rememberedDaemonId = daemonId;
    void rememberDaemonId(storage, daemonId, this.onError);
  }

  private stopShared(): void {
    this.sharedActive = false;
    const unsubscribe = this.unsubscribeShared;
    this.unsubscribeShared = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // The shell source is already detached when its cleanup throws.
      }
    }
    this.detachSharedHostListener();
  }

  private detachSharedHostListener(): void {
    this.sharedHostTracked = null;
    const unsubscribe = this.unsubscribeSharedHostStatus;
    this.unsubscribeSharedHostStatus = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // Ignore listener cleanup failures from a retired host.
      }
    }
  }

  private detachDirectHost(): void {
    const unsubscribe = this.unsubscribeDirectHostStatus;
    this.unsubscribeDirectHostStatus = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // Ignore listener cleanup failures from a retired host.
      }
    }
    const host = this.directHost;
    this.directHost = null;
    if (host !== null) {
      try {
        host.dispose();
      } catch {
        // The transport is already closed or closing.
      }
    }
  }

  private teardownSession(expected: InternalSession | null = this.session): void {
    const session = expected;
    if (session === null) return;
    if (this.session === session) this.session = null;
    session.disposed = true;
    session.hostConnected = false;
    try {
      session.controller.dispose();
    } catch {
      // Controller teardown must not block session cleanup.
    }
    try {
      session.registry.clear();
    } catch {
      // Registry cleanup continues to the next session.
    }
  }

  private markSessionDisconnected(): void {
    const session = this.session;
    if (session === null || session.disposed || !session.hostConnected) return;
    session.hostConnected = false;
    try {
      session.registry.disconnected();
      session.controller.notifyConnectionChanged();
    } catch (error) {
      this.onError?.(error, 'llm session disconnect');
    }
  }

  private handleDirectHostStatus(host: WebSocketSyncHost, status: WebSocketSyncHostStatus): void {
    if (this.directHost !== host) return;
    if (status === 'connected') {
      this.directEverReady = true;
      this.ensureSession(host, false, this.directToken);
      this.updateStatus('ready', null, true);
      return;
    }
    this.markSessionDisconnected();
    if (status === 'connecting') {
      this.updateStatus(this.directEverReady ? 'reconnecting' : 'connecting', null);
      return;
    }
    if (status === 'reconnecting') {
      this.updateStatus(
        this.directEverReady ? 'reconnecting' : 'error',
        this.directEverReady
          ? null
          : this.scrubMessage(this.session?.fatalError ?? UNREACHABLE_ERROR, UNREACHABLE_ERROR),
      );
      return;
    }
    this.updateStatus(
      'error',
      this.scrubMessage(this.session?.fatalError ?? CLOSED_ERROR, CLOSED_ERROR),
    );
  }

  private applySharedSource(): void {
    if (!this.sharedActive) return;
    const source = this.sharedSource;
    if (source === null || !source.isDesktop) return;
    const host = source.host;
    if (host === null) {
      this.applySharedWithoutHost(source);
      return;
    }
    if (this.sharedHostTracked !== host) {
      this.detachSharedHostListener();
      this.sharedHostTracked = host;
      this.unsubscribeSharedHostStatus = host.addStatusListener((status) => {
        if (this.sharedActive && this.sharedHostTracked === host) {
          this.handleSharedHostStatus(host, status);
        }
      });
    }
    this.handleSharedHostStatus(host, host.status);
  }

  private applySharedWithoutHost(source: SharedHostSource): void {
    this.markSessionDisconnected();
    const status = source.status;
    const starting = !status.bridgeAvailable || status.daemon.state === 'starting';
    if (starting) {
      this.updateStatus(this.session?.everReady ? 'reconnecting' : 'connecting', null);
      return;
    }
    const daemonUnavailable =
      status.daemon.state === 'stopped' || status.daemon.state === 'errored';
    const transportUnavailable =
      status.transport === 'closed' || status.transport === 'unavailable';
    if (daemonUnavailable || transportUnavailable) {
      this.updateStatus(
        'error',
        this.scrubMessage(
          status.reason ?? DESKTOP_DAEMON_UNAVAILABLE_ERROR,
          DESKTOP_DAEMON_UNAVAILABLE_ERROR,
        ),
      );
      return;
    }
    if (status.transport === 'reconnecting') {
      this.updateStatus(
        this.session?.everReady ? 'reconnecting' : 'error',
        this.session?.everReady
          ? null
          : this.scrubMessage(status.reason ?? UNREACHABLE_ERROR, UNREACHABLE_ERROR),
      );
      return;
    }
    this.updateStatus('connecting', null);
  }

  private handleSharedHostStatus(host: WebSocketSyncHost, status: WebSocketSyncHostStatus): void {
    if (!this.sharedActive || this.sharedHostTracked !== host) return;
    const source = this.sharedSource;
    if (source === null) return;
    const sourceStatus = source.status;
    if (sourceStatus.daemon.state === 'stopped' || sourceStatus.daemon.state === 'errored') {
      this.markSessionDisconnected();
      this.updateStatus(
        'error',
        this.scrubMessage(
          sourceStatus.reason ?? DESKTOP_DAEMON_UNAVAILABLE_ERROR,
          DESKTOP_DAEMON_UNAVAILABLE_ERROR,
        ),
      );
      return;
    }
    if (status === 'connected') {
      this.ensureSession(host, true, '');
      this.updateStatus('ready', null, true);
      return;
    }
    this.markSessionDisconnected();
    if (status === 'connecting') {
      this.updateStatus(this.session?.everReady ? 'reconnecting' : 'connecting', null);
      return;
    }
    if (status === 'reconnecting') {
      this.updateStatus(
        this.session?.everReady ? 'reconnecting' : 'error',
        this.session?.everReady
          ? null
          : this.scrubMessage(sourceStatus.reason ?? UNREACHABLE_ERROR, UNREACHABLE_ERROR),
      );
      return;
    }
    this.updateStatus(
      'error',
      this.scrubMessage(
        this.session?.fatalError ?? sourceStatus.reason ?? DESKTOP_CONNECTION_UNAVAILABLE_ERROR,
        DESKTOP_CONNECTION_UNAVAILABLE_ERROR,
      ),
    );
  }

  private ensureSession(host: WebSocketSyncHost, shared: boolean, token: string): InternalSession {
    const daemonId = host.daemonId;
    this.recordDaemonIdentity(daemonId);
    const existing = this.session;
    if (
      existing !== null &&
      !existing.disposed &&
      existing.host === host &&
      existing.daemonId === daemonId
    ) {
      existing.hostConnected = true;
      existing.everReady = true;
      try {
        existing.registry.connected();
        existing.controller.notifyConnectionChanged();
      } catch (error) {
        this.onError?.(error, 'llm session reconnect');
      }
      return existing;
    }
    if (existing !== null) {
      // Replacing the session for a different daemon identity must clear app-visible catalogs.
      if (existing.daemonId !== daemonId) this.clearEpochValue += 1;
      this.teardownSession(existing);
    }
    return this.createSession({
      host,
      daemonId,
      shared,
      offline: false,
      token,
      persistence: this.createPersistence(daemonId),
    });
  }

  private installOfflineSession(daemonId: string): void {
    const existing = this.session;
    if (existing !== null && existing.offline && existing.daemonId === daemonId) return;
    if (existing !== null) {
      if (existing.daemonId !== daemonId) this.clearEpochValue += 1;
      this.teardownSession(existing);
    }
    this.createSession({
      host: OFFLINE_SYNC_HOST,
      daemonId,
      shared: false,
      offline: true,
      token: '',
      persistence: this.createPersistence(daemonId),
    });
    this.notify();
  }

  private createSession(options: {
    readonly host: SyncHost;
    readonly daemonId: string | null;
    readonly shared: boolean;
    readonly offline: boolean;
    readonly token: string;
    readonly persistence: ManagedSyncPersistence;
  }): InternalSession {
    const { host, daemonId, shared, offline, token } = options;
    const generation = ++this.generationCounter;
    const registry = new SyncedStoreRegistry({
      host,
      persistence: options.persistence,
      ...(this.onError ? { onError: this.onError } : {}),
    });
    const allStores = openLlmSyncStores(registry);
    const stores: LlmSessionStores = {
      providers: allStores.providers,
      routing: allStores.routing,
      recovery: allStores.recovery,
    };
    const settings = createLlmSettingsClient(host, {
      isConnected: () => this.isConnected,
    });
    const providerTypesCache =
      this.storage !== undefined && daemonId !== null
        ? createProviderTypesCache({
            storage: this.storage,
            daemonId,
            ...(this.now ? { now: this.now } : {}),
            ...(this.onError ? { onError: this.onError } : {}),
          })
        : null;
    const controller = createProviderCatalogController({
      settings,
      providers: stores.providers,
      isConnected: () => this.isConnected,
      subscribeConnection: (listener) => this.addChangeListener(listener),
      ...(providerTypesCache !== null ? { providerTypesCache } : {}),
      ...(this.now ? { now: this.now } : {}),
      ...(this.freshnessWindowMs !== undefined
        ? { freshnessWindowMs: this.freshnessWindowMs }
        : {}),
      ...(this.backoff ? { backoff: this.backoff } : {}),
      ...(this.onError ? { onError: this.onError } : {}),
    });
    const session: InternalSession = {
      generation,
      daemonId,
      host,
      ownedHost: !shared && !offline,
      shared,
      offline,
      registry,
      stores,
      settings,
      chatHistory: {
        identity: daemonId ?? `memory:${generation}`,
        settings,
        openSessions: () => openChatSessionsStream(registry),
        openTranscript: (id) => openChatTranscriptStream(registry, id),
      },
      controller,
      providerTypesCache,
      token,
      disposed: false,
      hostConnected: !offline,
      everReady: !offline,
      fatalError: null,
    };
    this.session = session;
    return session;
  }

  private createPersistence(daemonId: string | null): ManagedSyncPersistence {
    if (this.storage !== undefined && daemonId !== null) {
      return createLlmProviderSyncPersistence({
        storage: this.storage,
        daemonId,
        ...(this.now ? { now: this.now } : {}),
        ...(this.onError ? { onError: this.onError } : {}),
      });
    }
    return createDaemonMemoryPersistence({
      ...(this.onError ? { onError: this.onError } : {}),
    });
  }

  private handleHostError(host: WebSocketSyncHost, error: unknown, context: string): void {
    if (!(error instanceof SyncRpcError)) return;
    const envelope = error.envelope;
    const fatal =
      envelope.code === 'unauthorized' ||
      envelope.code === 'unsupported' ||
      (context === 'handshake' && !envelope.retryable);
    if (!fatal) return;
    if (this.directHost === host) {
      const token = this.directToken;
      const message = safeEnvelopeMessage(envelope, token);
      const session = this.session;
      if (session !== null && !session.offline) {
        session.fatalError = message;
        this.teardownSession();
        this.clearEpochValue += 1;
      }
      this.detachDirectHost();
      this.directToken = '';
      this.updateStatus('error', message, true);
      return;
    }
    if (this.sharedHostTracked === host) {
      const message = safeEnvelopeMessage(envelope, this.session?.token ?? '');
      if (this.session !== null) this.session.fatalError = message;
      this.markSessionDisconnected();
      this.updateStatus('error', message, true);
    }
  }

  private scrubMessage(value: unknown, fallback: string): string {
    if (value instanceof Error) {
      return (
        sanitizeLlmDiagnostic(value.message, this.session?.token ?? this.directToken, 240) ??
        fallback
      );
    }
    if (typeof value !== 'string') return fallback;
    return sanitizeLlmDiagnostic(value, this.session?.token ?? this.directToken, 240) ?? fallback;
  }

  private updateStatus(next: LlmConnectionStatus, error: string | null, forceNotify = false): void {
    const changed = this.currentStatus !== next || this.currentError !== error;
    this.currentStatus = next;
    this.currentError = error;
    if (changed || forceNotify) this.notify();
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (error) {
        this.onError?.(error, 'llm connection listener');
      }
    }
  }
}
