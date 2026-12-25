// New file (not derived from Paseo): WebSocket SyncHost adapter for the local daemon runtime.

import {
  RUNTIME_DAEMON_ID_MAX_LENGTH,
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REQUEST_ID_MAX_LENGTH,
  RUNTIME_UNSUBSCRIBE_TYPE,
  RUNTIME_WELCOME_TYPE,
  isSupportedRuntimeProtocolVersion,
  type RuntimeHelloRequest,
  type RuntimeUnsubscribeRequest,
} from '@ophinion/protocol/runtime/descriptor';
import type {
  SyncErrorEnvelope,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '@ophinion/protocol/sync/descriptor';
import { RetryPolicy, type RetryPolicyOptions, type RetryScheduler } from '../sync/backoff.js';
import {
  SyncRpcError,
  isSyncErrorEnvelope,
  isSyncUpdatePayload,
  type SyncHost,
  type SyncRequestOptions,
  type SyncSubscription,
  type SyncSubscriptionObserver,
} from '../sync/host.js';

export type WebSocketSyncHostStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export type WebSocketStatusListener = (status: WebSocketSyncHostStatus) => void;

export type WebSocketErrorReporter = (error: unknown, context: string) => void;

/** The subset of a WebSocket the transport uses; matches the browser and React Native APIs. */
export interface WebSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export type WebSocketFactory = (url: string) => WebSocketLike;

/**
 * A transport channel that opens {@link WebSocketLike} connections without a browser URL or HTTP
 * origin. The host calls {@link WebSocketChannel.connect} for the initial connection and on every
 * reconnect, then owns the returned socket through the regular lifecycle.
 */
export interface WebSocketChannel {
  connect(): WebSocketLike;
}

export interface WebSocketSyncHostOptions {
  /** Browser WebSocket endpoint; required unless `desktopBridge` is provided. */
  url?: string;
  /** Explicit desktop bridge channel; replaces browser WebSocket creation and needs no URL. */
  desktopBridge?: WebSocketChannel;
  token: string;
  clientId?: string;
  /** Injected WebSocket constructor; defaults to `globalThis.WebSocket`. */
  webSocket?: WebSocketConstructor;
  /** Injected WebSocket factory; takes precedence over `webSocket`. */
  webSocketFactory?: WebSocketFactory;
  /** Per-request and handshake timeout. Default 30000 ms. */
  requestTimeoutMs?: number;
  /** Maximum in-flight requests. Default 1024. */
  maxPendingRequests?: number;
  /** Reconnect backoff settings passed to `RetryPolicy`. */
  backoff?: Partial<RetryPolicyOptions>;
  /** Deterministic timer scheduler shared by request timeouts and reconnect backoff. */
  scheduler?: RetryScheduler;
  onError?: WebSocketErrorReporter;
  /** Initial status listener; equivalent to calling `addStatusListener`. */
  onStatusChange?: WebSocketStatusListener;
}

interface PendingRequest {
  readonly requestId: string;
  readonly responseType: string;
  readonly resolve: (payload: Record<string, unknown>) => void;
  readonly reject: (error: unknown) => void;
  timer: unknown;
  timerActive: boolean;
}

interface HandshakeState {
  readonly requestId: string;
  timer: unknown;
  timerActive: boolean;
}

interface SubscriptionBase {
  readonly subscriptionId: string | null;
  notifyUpdate(frame: SyncUpdatePayload<unknown>): void;
  handleConnectionLoss(error: unknown): void;
  disposeSilently(): void;
}

interface HostSubscriptionBridge {
  register(id: string, subscription: SubscriptionBase): void;
  unregister(id: string, subscription: SubscriptionBase): void;
  has(id: string): boolean;
  sendUnsubscribe(id: string): void;
  isDisposed(): boolean;
  report(error: unknown, context: string): void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_PENDING_REQUESTS = 1024;

let generatedClientCounter = 0;

const defaultScheduler: RetryScheduler = {
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function rpcError(
  code: SyncErrorEnvelope['code'],
  message: string,
  retryable: boolean,
  domainCode?: string,
): SyncRpcError {
  return new SyncRpcError({
    code,
    message,
    retryable,
    ...(domainCode !== undefined ? { domainCode } : {}),
  });
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function throwSubscriptionError(value: object): void {
  const error = 'error' in value ? value.error : undefined;
  if (error === undefined || error === null) return;
  if (isSyncErrorEnvelope(error)) throw new SyncRpcError(error);
  throw new Error('Subscription response included an error');
}

function subscriptionIdOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Subscription response must be an object');
  }
  throwSubscriptionError(value);
  const subscriptionId = 'subscriptionId' in value ? value.subscriptionId : undefined;
  if (!nonEmptyString(subscriptionId)) {
    throw new Error('Subscription response did not include a subscriptionId');
  }
  return subscriptionId;
}

function createClientId(): string {
  const cryptoApi = globalThis.crypto;
  const suffix =
    cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID()
      : `${Date.now().toString(36)}-${++generatedClientCounter}`;
  return `client-${suffix}`;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  const globals = globalThis as unknown as { WebSocket?: WebSocketConstructor };
  const constructor = globals.WebSocket;
  if (!constructor) throw new Error('No WebSocket implementation is available');
  return new constructor(url);
}

/**
 * Host subscription handle with deferred initial request: the request starts when the first
 * observer attaches. Accepted responses are cached for later observers; live updates route by
 * subscription id.
 */
class HostSubscription<T extends { subscriptionId?: string }>
  implements SyncSubscription<T>, SubscriptionBase
{
  private readonly bridge: HostSubscriptionBridge;
  private readonly request: (accept: (value: T) => void) => Promise<T>;
  private readonly observers = new Set<SyncSubscriptionObserver<T>>();
  private id: string | null = null;
  private snapshot: T | null = null;
  private accepted = false;
  private started = false;
  private released = false;
  private failed = false;
  private lateUnsubscribed = false;

  constructor(bridge: HostSubscriptionBridge, request: (accept: (value: T) => void) => Promise<T>) {
    this.bridge = bridge;
    this.request = request;
  }

  get subscriptionId(): string | null {
    return this.id;
  }

  subscribe(observer: SyncSubscriptionObserver<T>): () => void {
    if (this.released || this.failed || this.bridge.isDisposed()) return () => {};
    this.observers.add(observer);
    if (this.accepted && this.snapshot !== null) {
      this.deliverSnapshot(observer, this.snapshot);
    }
    if (!this.started) this.start();
    return () => {
      this.observers.delete(observer);
    };
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    const id = this.id;
    this.id = null;
    this.observers.clear();
    this.snapshot = null;
    if (id === null) return;
    try {
      this.bridge.unregister(id, this);
      this.bridge.sendUnsubscribe(id);
    } catch (error) {
      this.bridge.report(error, 'subscription release');
    }
  }

  notifyUpdate(frame: SyncUpdatePayload<unknown>): void {
    if (this.released || this.failed || this.bridge.isDisposed()) return;
    for (const observer of Array.from(this.observers)) {
      try {
        observer.update(frame);
      } catch (error) {
        this.bridge.report(error, 'subscription observer');
      }
    }
  }

  handleConnectionLoss(error: unknown): void {
    if (this.released || this.failed) return;
    const observers = Array.from(this.observers);
    this.released = true;
    this.id = null;
    this.snapshot = null;
    this.observers.clear();
    this.notifyErrorObservers(observers, error);
  }

  disposeSilently(): void {
    this.released = true;
    this.id = null;
    this.snapshot = null;
    this.observers.clear();
  }

  private start(): void {
    if (this.started || this.released || this.failed || this.bridge.isDisposed()) return;
    this.started = true;
    let result: Promise<T>;
    try {
      result = this.request((value) => this.accept(value));
    } catch (error) {
      this.fail(error);
      return;
    }
    void Promise.resolve(result)
      .then((value) => {
        if (this.released || this.failed || this.accepted) return;
        try {
          this.accept(value);
        } catch (error) {
          this.fail(error);
        }
      })
      .catch((error: unknown) => {
        this.fail(error);
      });
  }

  private accept(value: T): void {
    if (this.bridge.isDisposed()) {
      this.disposeSilently();
      return;
    }
    if (this.released) {
      this.sendLateUnsubscribe(value);
      return;
    }
    if (this.failed || this.accepted) return;
    const subscriptionId = subscriptionIdOf(value);
    if (this.bridge.has(subscriptionId)) {
      throw new Error(`Subscription id '${subscriptionId}' is already active`);
    }
    this.id = subscriptionId;
    this.snapshot = value;
    this.accepted = true;
    this.bridge.register(subscriptionId, this);
    for (const observer of Array.from(this.observers)) {
      this.deliverSnapshot(observer, value);
    }
  }

  private sendLateUnsubscribe(value: T): void {
    if (this.lateUnsubscribed || typeof value !== 'object' || value === null) return;
    const lateId = 'subscriptionId' in value ? value.subscriptionId : undefined;
    if (!nonEmptyString(lateId)) return;
    this.lateUnsubscribed = true;
    this.bridge.sendUnsubscribe(lateId);
  }

  private fail(error: unknown): void {
    if (this.released || this.failed) return;
    if (this.bridge.isDisposed()) {
      this.disposeSilently();
      return;
    }
    this.failed = true;
    const id = this.id;
    if (id !== null) {
      this.id = null;
      this.bridge.unregister(id, this);
    }
    this.snapshot = null;
    const observers = Array.from(this.observers);
    this.observers.clear();
    this.notifyErrorObservers(observers, error);
  }

  private deliverSnapshot(observer: SyncSubscriptionObserver<T>, payload: T): void {
    try {
      observer.snapshot(payload);
    } catch (error) {
      this.bridge.report(error, 'subscription observer');
    }
  }

  private notifyErrorObservers(observers: SyncSubscriptionObserver<T>[], error: unknown): void {
    for (const observer of observers) {
      if (!observer.error) continue;
      try {
        observer.error(error);
      } catch (observerError) {
        this.bridge.report(observerError, 'subscription observer');
      }
    }
  }
}

/**
 * Adapts the daemon runtime WebSocket protocol to {@link SyncHost}. Connects immediately,
 * authenticates with `runtime.hello`/`runtime.welcome`, correlates requests by request id and
 * response type, routes live frames by subscription id, and reconnects with capped backoff.
 * There is no offline queue.
 */
export class WebSocketSyncHost implements SyncHost {
  readonly #token: string;
  private readonly clientId: string;
  private readonly createSocket: () => WebSocketLike;
  private readonly requestTimeoutMs: number;
  private readonly maxPendingRequests: number;
  private readonly scheduler: RetryScheduler;
  private readonly retryPolicy: RetryPolicy;
  private readonly onError: WebSocketErrorReporter | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly subscriptions = new Map<string, SubscriptionBase>();
  private readonly statusListeners = new Set<WebSocketStatusListener>();
  private readonly bridge: HostSubscriptionBridge;

  private currentStatus: WebSocketSyncHostStatus = 'closed';
  private currentDaemonId: string | null = null;
  private socket: WebSocketLike | null = null;
  private handshake: HandshakeState | null = null;
  private requestCounter = 0;
  private disposed = false;
  private reconnectPaused = false;

  constructor(options: WebSocketSyncHostOptions) {
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs < 0) {
      throw new RangeError('requestTimeoutMs must be a non-negative finite number');
    }
    const maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    if (!Number.isSafeInteger(maxPendingRequests) || maxPendingRequests < 1) {
      throw new RangeError('maxPendingRequests must be a positive integer');
    }
    const desktopBridge = options.desktopBridge;
    if (desktopBridge !== undefined && options.url !== undefined) {
      throw new TypeError('Provide either url or desktopBridge, not both');
    }
    if (desktopBridge === undefined && options.url === undefined) {
      throw new TypeError('WebSocketSyncHost requires a url or a desktopBridge channel');
    }
    this.#token = options.token;
    this.clientId = options.clientId ?? createClientId();
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxPendingRequests = maxPendingRequests;
    this.scheduler = options.scheduler ?? options.backoff?.scheduler ?? defaultScheduler;
    this.retryPolicy = new RetryPolicy({ ...(options.backoff ?? {}), scheduler: this.scheduler });
    this.onError = options.onError;
    if (desktopBridge !== undefined) {
      this.createSocket = () => desktopBridge.connect();
    } else {
      const url = options.url as string;
      const constructor = options.webSocket;
      const factory = options.webSocketFactory;
      if (factory !== undefined) {
        this.createSocket = () => factory(url);
      } else if (constructor !== undefined) {
        this.createSocket = () => new constructor(url);
      } else {
        this.createSocket = () => defaultWebSocketFactory(url);
      }
    }
    this.bridge = {
      register: (id, subscription) => {
        this.subscriptions.set(id, subscription);
      },
      unregister: (id, subscription) => {
        if (this.subscriptions.get(id) === subscription) this.subscriptions.delete(id);
      },
      has: (id) => this.subscriptions.has(id),
      sendUnsubscribe: (id) => this.sendUnsubscribe(id),
      isDisposed: () => this.disposed,
      report: (error, context) => this.reportError(error, context),
    };
    if (options.onStatusChange) this.statusListeners.add(options.onStatusChange);
    this.connect();
  }

  get status(): WebSocketSyncHostStatus {
    return this.currentStatus;
  }

  /** Stable daemon identity from the current accepted welcome; null while not connected. */
  get daemonId(): string | null {
    return this.currentDaemonId;
  }

  addStatusListener(listener: WebSocketStatusListener): () => void {
    if (this.disposed) return () => {};
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Starts a connection when none is active; idempotent while connecting/connected/reconnecting. */
  connect(): void {
    if (this.disposed || this.socket !== null || this.retryPolicy.hasTimer()) return;
    if (this.currentStatus === 'connected' || this.currentStatus === 'connecting') return;
    this.reconnectPaused = false;
    this.retryPolicy.cancel();
    this.retryPolicy.reset();
    this.setStatus('connecting');
    this.openSocket();
  }

  request(
    message: Record<string, unknown>,
    responseType: string,
    options?: SyncRequestOptions,
  ): Promise<SyncResponsePayload<unknown, unknown> | Record<string, unknown>> {
    if (this.disposed || this.currentStatus !== 'connected' || this.socket === null) {
      return Promise.reject(rpcError('unavailable', 'WebSocket transport is not connected', true));
    }
    const timeoutMs = options?.timeout ?? this.requestTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(
        rpcError('invalid_request', 'Request timeout must be a non-negative number', false),
      );
    }
    const type = nonEmptyString(message.type) ? message.type : null;
    if (type === null) {
      return Promise.reject(rpcError('invalid_request', 'Request message requires a type', false));
    }
    if (!nonEmptyString(responseType)) {
      return Promise.reject(rpcError('invalid_request', 'Response type is required', false));
    }
    const messageId = nonEmptyString(message.requestId) ? message.requestId : null;
    const optionId = nonEmptyString(options?.requestId) ? options.requestId : null;
    if (
      (messageId !== null && messageId.length > RUNTIME_REQUEST_ID_MAX_LENGTH) ||
      (optionId !== null && optionId.length > RUNTIME_REQUEST_ID_MAX_LENGTH)
    ) {
      return Promise.reject(
        rpcError('invalid_request', 'Request id exceeds the maximum length', false),
      );
    }
    const requestId = messageId ?? optionId ?? this.nextRequestId('req');
    if (this.pending.has(requestId)) {
      return Promise.reject(
        rpcError('conflict', `Request id '${requestId}' is already pending`, false),
      );
    }
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(
        rpcError(
          'unavailable',
          `Pending request limit of ${this.maxPendingRequests} reached`,
          true,
        ),
      );
    }
    let resolve!: (payload: Record<string, unknown>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Record<string, unknown>>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const pending: PendingRequest = {
      requestId,
      responseType,
      resolve,
      reject,
      timer: null,
      timerActive: false,
    };
    this.pending.set(requestId, pending);
    pending.timerActive = true;
    pending.timer = this.scheduler.setTimeout(() => {
      if (!this.pending.delete(requestId)) return;
      pending.timerActive = false;
      pending.reject(rpcError('timeout', `Request timed out after ${timeoutMs} ms`, true));
    }, timeoutMs);

    const outbound: Record<string, unknown> = { ...message, type, requestId };
    let frame: string;
    try {
      frame = JSON.stringify(outbound);
    } catch {
      this.rejectPending(
        pending,
        rpcError('invalid_request', 'Request is not serializable', false),
      );
      return promise;
    }
    const socket = this.socket;
    try {
      socket.send(frame);
    } catch (error) {
      this.rejectPending(pending, rpcError('unavailable', 'Failed to send request frame', true));
      this.handleSocketDown(socket, error, true);
    }
    return promise as Promise<SyncResponsePayload<unknown, unknown> | Record<string, unknown>>;
  }

  observe<T extends { subscriptionId?: string }>(
    request: (accept: (value: T) => void) => Promise<T>,
  ): SyncSubscription<T> {
    const subscription = new HostSubscription<T>(this.bridge, request);
    if (this.disposed) subscription.disposeSilently();
    return subscription;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reconnectPaused = true;
    this.retryPolicy.cancel();
    const socket = this.socket;
    if (socket) {
      this.detachSocket(socket, true);
    } else {
      this.clearHandshake();
    }
    const disposedError = rpcError('unavailable', 'WebSocket transport disposed', true);
    this.rejectAllPending(disposedError);
    for (const subscription of this.subscriptions.values()) subscription.disposeSilently();
    this.subscriptions.clear();
    this.currentDaemonId = null;
    this.setStatus('closed');
    this.statusListeners.clear();
  }

  private openSocket(): void {
    if (this.disposed || this.reconnectPaused) return;
    let socket: WebSocketLike;
    try {
      socket = this.createSocket();
    } catch (error) {
      this.reportError(error, 'socket open');
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.handleOpen(socket);
    };
    socket.onmessage = (event) => {
      this.handleMessage(socket, event);
    };
    socket.onerror = (event) => {
      this.handleSocketDown(socket, event, true);
    };
    socket.onclose = () => {
      this.handleSocketDown(socket, undefined, false);
    };
  }

  private handleOpen(socket: WebSocketLike): void {
    if (this.disposed || socket !== this.socket) return;
    const requestId = this.nextRequestId('hello');
    const handshake: HandshakeState = {
      requestId,
      timer: null,
      timerActive: true,
    };
    this.handshake = handshake;
    handshake.timer = this.scheduler.setTimeout(() => {
      if (this.handshake !== handshake || this.disposed) return;
      handshake.timerActive = false;
      this.handleHandshakeFailure(
        socket,
        rpcError('timeout', `Runtime handshake timed out after ${this.requestTimeoutMs} ms`, true),
      );
    }, this.requestTimeoutMs);
    const hello: RuntimeHelloRequest = {
      type: RUNTIME_HELLO_TYPE,
      requestId,
      clientId: this.clientId,
      token: this.#token,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    };
    try {
      socket.send(JSON.stringify(hello));
    } catch (error) {
      this.handleHandshakeFailure(
        socket,
        rpcError('unavailable', 'Failed to send runtime handshake', true),
      );
      this.reportError(error, 'handshake send');
    }
  }

  private handleMessage(socket: WebSocketLike, event: { data: unknown }): void {
    if (this.disposed || socket !== this.socket) return;
    const frame = this.parseFrame(event.data);
    if (!frame) return;
    const { type, payload } = frame;
    if (type === RUNTIME_WELCOME_TYPE) {
      this.handleWelcome(socket, payload);
      return;
    }
    if (type === RUNTIME_ERROR_TYPE) {
      this.handleRuntimeError(socket, payload);
      return;
    }
    if ('requestId' in payload) {
      this.handleResponseFrame(type, payload);
      return;
    }
    this.handleLivePayload(payload);
  }

  private parseFrame(data: unknown): { type: string; payload: object } | null {
    if (typeof data !== 'string') {
      this.reportError(new Error('Unsupported non-text WebSocket frame'), 'receive');
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      this.reportError(error, 'receive');
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.reportError(new Error('Malformed WebSocket frame'), 'receive');
      return null;
    }
    const type = 'type' in parsed ? parsed.type : undefined;
    const payload = 'payload' in parsed ? parsed.payload : null;
    if (
      typeof type !== 'string' ||
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload)
    ) {
      this.reportError(new Error('Malformed WebSocket frame'), 'receive');
      return null;
    }
    return { type, payload };
  }

  private handleResponseFrame(type: string, payload: object): void {
    const requestId = 'requestId' in payload ? payload.requestId : undefined;
    if (typeof requestId !== 'string') {
      this.reportError(new Error('Malformed response frame'), 'receive');
      return;
    }
    const pending = this.pending.get(requestId);
    if (!pending || pending.responseType !== type) return;
    const response = payload as Record<string, unknown>;
    this.resolvePending(pending, response);
  }

  private handleLivePayload(payload: object): void {
    if (!isSyncUpdatePayload(payload)) {
      this.reportError(new Error('Malformed sync update payload'), 'receive');
      return;
    }
    if (typeof payload.subscriptionId !== 'string') return;
    const subscription = this.subscriptions.get(payload.subscriptionId);
    if (!subscription) return;
    subscription.notifyUpdate(payload);
  }

  private handleWelcome(socket: WebSocketLike, payload: object): void {
    const handshake = this.handshake;
    const requestId = 'requestId' in payload ? payload.requestId : undefined;
    if (!handshake || requestId !== handshake.requestId) return;
    const version = 'protocolVersion' in payload ? payload.protocolVersion : undefined;
    if (typeof version !== 'number') {
      this.handleHandshakeFailure(
        socket,
        rpcError('invalid_request', 'Malformed runtime.welcome payload', false),
      );
      return;
    }
    if (!isSupportedRuntimeProtocolVersion(version)) {
      this.handleHandshakeFailure(
        socket,
        rpcError(
          'unsupported',
          `Unsupported runtime protocol version ${version}`,
          false,
          'protocol_version',
        ),
      );
      return;
    }
    const serverVersion = 'serverVersion' in payload ? payload.serverVersion : undefined;
    const connectionId = 'connectionId' in payload ? payload.connectionId : undefined;
    if (!nonEmptyString(serverVersion) || !nonEmptyString(connectionId)) {
      this.handleHandshakeFailure(
        socket,
        rpcError('invalid_request', 'Malformed runtime.welcome payload', false),
      );
      return;
    }
    const rawDaemonId = 'daemonId' in payload ? payload.daemonId : undefined;
    this.currentDaemonId =
      typeof rawDaemonId === 'string' &&
      rawDaemonId.length > 0 &&
      rawDaemonId.length <= RUNTIME_DAEMON_ID_MAX_LENGTH &&
      rawDaemonId.trim().length > 0
        ? rawDaemonId
        : null;
    this.clearHandshake();
    this.retryPolicy.reset();
    this.setStatus('connected');
  }

  private handleRuntimeError(socket: WebSocketLike, payload: object): void {
    const requestId =
      'requestId' in payload && typeof payload.requestId === 'string'
        ? payload.requestId
        : undefined;
    const rawError = 'error' in payload ? payload.error : undefined;
    const envelope: SyncErrorEnvelope = isSyncErrorEnvelope(rawError)
      ? rawError
      : {
          code: 'invalid_request',
          message: 'Malformed runtime error envelope',
          retryable: false,
        };
    const error = new SyncRpcError(envelope);
    const handshake = this.handshake;
    if (handshake && (requestId === undefined || requestId === handshake.requestId)) {
      this.handleHandshakeFailure(socket, error);
      return;
    }
    if (requestId !== undefined) {
      const pending = this.pending.get(requestId);
      if (pending) {
        this.rejectPending(pending, error);
        return;
      }
    }
    this.reportError(error, 'runtime error');
  }

  private handleHandshakeFailure(socket: WebSocketLike, error: SyncRpcError): void {
    if (this.disposed || socket !== this.socket) return;
    this.reportError(error, 'handshake');
    this.detachSocket(socket, true);
    const fatal =
      !error.envelope.retryable ||
      error.envelope.code === 'unauthorized' ||
      error.envelope.code === 'unsupported';
    if (fatal) {
      this.reconnectPaused = true;
      this.retryPolicy.cancel();
      this.setStatus('closed');
      return;
    }
    this.scheduleReconnect();
  }

  private handleSocketDown(socket: WebSocketLike, cause: unknown, closeSocket: boolean): void {
    if (this.disposed || socket !== this.socket) return;
    if (cause !== undefined) this.reportError(cause, 'socket error');
    this.detachSocket(socket, closeSocket);
    const downError = rpcError('unavailable', 'WebSocket connection closed', true);
    this.rejectAllPending(downError);
    this.clearSubscriptionsOnLoss(downError);
    this.scheduleReconnect();
  }

  private detachSocket(socket: WebSocketLike, closeSocket: boolean): void {
    if (this.socket === socket) this.socket = null;
    this.currentDaemonId = null;
    this.clearHandshake();
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (!closeSocket) return;
    try {
      socket.close();
    } catch (error) {
      this.reportError(error, 'socket close');
    }
  }

  private clearHandshake(): void {
    const handshake = this.handshake;
    if (!handshake) return;
    this.handshake = null;
    if (handshake.timerActive) {
      handshake.timerActive = false;
      this.scheduler.clearTimeout(handshake.timer);
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectPaused) return;
    this.retryPolicy.schedule(() => {
      if (this.disposed || this.reconnectPaused || this.socket !== null) return;
      this.openSocket();
    });
    this.setStatus('reconnecting');
  }

  private nextRequestId(prefix: 'req' | 'hello' | 'unsub'): string {
    let id: string;
    do {
      this.requestCounter += 1;
      id = `${prefix}-${this.requestCounter}`;
    } while (this.pending.has(id));
    return id;
  }

  private resolvePending(pending: PendingRequest, payload: Record<string, unknown>): void {
    if (!this.pending.delete(pending.requestId)) return;
    this.clearPendingTimer(pending);
    pending.resolve(payload);
  }

  private rejectPending(pending: PendingRequest, error: unknown): void {
    if (!this.pending.delete(pending.requestId)) return;
    this.clearPendingTimer(pending);
    pending.reject(error);
  }

  private clearPendingTimer(pending: PendingRequest): void {
    if (!pending.timerActive) return;
    pending.timerActive = false;
    this.scheduler.clearTimeout(pending.timer);
  }

  private rejectAllPending(error: unknown): void {
    for (const pending of Array.from(this.pending.values())) {
      this.rejectPending(pending, error);
    }
  }

  private clearSubscriptionsOnLoss(error: unknown): void {
    const lost = Array.from(this.subscriptions.values());
    this.subscriptions.clear();
    for (const subscription of lost) subscription.handleConnectionLoss(error);
  }

  private sendUnsubscribe(subscriptionId: string): void {
    if (this.disposed || this.currentStatus !== 'connected' || this.socket === null) return;
    const frame: RuntimeUnsubscribeRequest = {
      type: RUNTIME_UNSUBSCRIBE_TYPE,
      requestId: this.nextRequestId('unsub'),
      subscriptionId,
    };
    let text: string;
    try {
      text = JSON.stringify(frame);
    } catch (error) {
      this.reportError(error, 'unsubscribe');
      return;
    }
    try {
      this.socket.send(text);
    } catch (error) {
      this.reportError(error, 'unsubscribe');
    }
  }

  private setStatus(status: WebSocketSyncHostStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    for (const listener of Array.from(this.statusListeners)) {
      try {
        listener(status);
      } catch (error) {
        this.reportError(error, 'status listener');
      }
    }
  }

  private reportError(error: unknown, context: string): void {
    if (!this.onError) return;
    try {
      this.onError(error, context);
    } catch {
      // The error reporter itself must never break the transport.
    }
  }
}
