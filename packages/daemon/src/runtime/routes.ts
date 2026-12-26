import {
  RuntimePingSchema,
  RuntimeShutdownSchema,
  RuntimeUnsubscribeSchema,
} from '@ophinion/protocol/runtime/schemas';
import {
  RUNTIME_CLIENT_ID_MAX_LENGTH,
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_MESSAGE_TYPES,
  RUNTIME_PING_TYPE,
  RUNTIME_PONG_TYPE,
  RUNTIME_REQUEST_ID_MAX_LENGTH,
  RUNTIME_SHUTDOWN_RESPONSE_TYPE,
  RUNTIME_SHUTDOWN_TYPE,
  RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH,
  RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE,
  RUNTIME_UNSUBSCRIBE_TYPE,
  type RuntimeErrorPayload,
} from '@ophinion/protocol/runtime/descriptor';
import { createSyncErrorEnvelope } from '@ophinion/protocol/sync/errors';
import type {
  SyncCursor,
  SyncErrorEnvelope,
  SyncPageRequest,
  SyncRequest,
  SyncResource,
  SyncSubscribe,
  SyncTransactionRequest,
} from '@ophinion/protocol/sync/descriptor';
import type { SyncTransactionDescriptor } from '@ophinion/protocol/sync/transaction';
import {
  createSyncTransactionCoordinator,
  handleSyncRequest,
  SyncDomainError,
  toInternalErrorEnvelope,
  type HandleSyncRequestOptions,
  type InMemorySyncDelivery,
  type SyncBackend,
  type SyncDeliveryMessage,
  type SyncTransactionCommitResult,
  type SyncTransactionCoordinator,
  type SyncTransactionCoordinatorOptions,
  type SyncTransactionCommitContext,
  type SyncTransactionEnvelope,
  type SyncTransactionHandler,
  type SyncTransactionReceiptResolver,
} from '../sync/index.js';
import type { RuntimeConnectionIdentity, RuntimeConnectionPort } from './connection.js';
import {
  LLM_SETTINGS_RESPONSE_TYPE,
  LLM_SETTINGS_REQUEST_TYPE,
  LOCAL_RUNTIME_CALLER_ID,
} from '../llm/settings.js';

const MAX_CURSOR_EPOCH_LENGTH = 128;
const DEFAULT_MAX_RESOURCE_ROUTES = 256;
const DEFAULT_MAX_TRANSACTION_ROUTES = 256;

export interface RegisterResourceOptions<
  TArgs = unknown,
  TSnapshot = unknown,
  TDelta = unknown,
  TLive = unknown,
  TPage extends SyncPageRequest = SyncPageRequest,
> {
  resource: SyncResource<string, TArgs, TSnapshot, TDelta, TLive, TPage>;
  backend: SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>;
  authorize?: (args: TArgs, identity: RuntimeConnectionIdentity) => void | Promise<void>;
  allow?: (args: TArgs, identity: RuntimeConnectionIdentity) => boolean;
  projectResponse?: HandleSyncRequestOptions<
    TArgs,
    TSnapshot,
    TDelta,
    TLive,
    TPage
  >['projectResponse'];
  projectLive?: HandleSyncRequestOptions<TArgs, TSnapshot, TDelta, TLive, TPage>['projectLive'];
  maxBufferedFrames?: number;
  maxBufferedBytes?: number;
  maxResponseBytes?: number;
  maxPageSize?: number;
}

export interface RegisterTransactionOptions<TArgs = unknown, TIntent = unknown> {
  transaction: SyncTransactionDescriptor<string, TArgs, TIntent>;
  authorize?: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => void | SyncErrorEnvelope | Promise<void | SyncErrorEnvelope>;
  commit: (
    request: SyncTransactionRequest<TArgs, TIntent>,
    context: SyncTransactionCommitContext,
  ) => SyncTransactionCommitResult | Promise<SyncTransactionCommitResult>;
  /** Durable receipt lookup consulted before expiring or re-executing an identity. */
  resolveReceipt?: SyncTransactionReceiptResolver;
  /** Durable session retirement check consulted when no receipt exists. */
  isSessionRetired?: (clientId: string) => boolean | Promise<boolean>;
}

type StoredResource = SyncResource<string, unknown, unknown, unknown, unknown, SyncPageRequest>;
type StoredBackend = SyncBackend<unknown, unknown, unknown, unknown, SyncPageRequest>;

interface ResourceEntry {
  resource: StoredResource;
  backend: StoredBackend;
  authorize?: (args: unknown, identity: RuntimeConnectionIdentity) => void | Promise<void>;
  allow?: (args: unknown, identity: RuntimeConnectionIdentity) => boolean;
  projectResponse?: HandleSyncRequestOptions<
    unknown,
    unknown,
    unknown,
    unknown,
    SyncPageRequest
  >['projectResponse'];
  projectLive?: HandleSyncRequestOptions<
    unknown,
    unknown,
    unknown,
    unknown,
    SyncPageRequest
  >['projectLive'];
  maxBufferedFrames?: number;
  maxBufferedBytes?: number;
  maxResponseBytes?: number;
  maxPageSize?: number;
}

interface TransactionEntry {
  handler: SyncTransactionHandler<unknown, unknown>;
}

export type RuntimeErrorReporter = (error: unknown, context: string) => void;

export interface RuntimeDispatcherOptions {
  delivery: InMemorySyncDelivery;
  handleSettings: (request: unknown, identity: RuntimeConnectionIdentity) => Promise<unknown>;
  /** Invoked after an authenticated `runtime.shutdown` acknowledgement has been queued. */
  onShutdown?: () => void | Promise<void>;
  maxResourceRoutes?: number;
  maxTransactionRoutes?: number;
  /** Shared bounds for transaction identities and completed outcomes across every route. */
  transactionLimits?: SyncTransactionCoordinatorOptions;
  now?: () => number;
  /** Derives the caller identity used by resources and commands from the connection. */
  resolveConnectionIdentity?: (connection: RuntimeConnectionPort) => RuntimeConnectionIdentity;
  onError?: RuntimeErrorReporter;
}

type SyncRequestParse =
  { ok: true; request: SyncRequest<unknown, SyncPageRequest> } | { ok: false };

interface ParsedTransaction {
  requestId: string;
  clientId: string;
  transactionId: number;
  baseSyncId?: number;
  args: unknown;
  intent: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function extractRequestId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const id = value.requestId;
  return isBoundedString(id, RUNTIME_REQUEST_ID_MAX_LENGTH) ? id : undefined;
}

export function sendRuntimeError(
  connection: RuntimeConnectionPort,
  requestId: string | undefined,
  error: SyncErrorEnvelope,
): void {
  const payload: RuntimeErrorPayload = {
    ...(requestId !== undefined ? { requestId } : {}),
    error,
  };
  connection.send({ type: RUNTIME_ERROR_TYPE, payload });
}

function invalidRequestEnvelope(): SyncErrorEnvelope {
  return createSyncErrorEnvelope({ code: 'invalid_request', message: 'Invalid request' });
}

function parseSubscribe(
  raw: unknown,
): { ok: true; value: SyncSubscribe | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false };
  const subscriptionId = raw.subscriptionId;
  if (
    subscriptionId !== undefined &&
    !isBoundedString(subscriptionId, RUNTIME_SUBSCRIPTION_ID_MAX_LENGTH)
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    value: subscriptionId !== undefined ? { subscriptionId } : {},
  };
}

function parseCursor(raw: unknown): { ok: true; value: SyncCursor | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false };
  if (!isBoundedString(raw.epoch, MAX_CURSOR_EPOCH_LENGTH)) return { ok: false };
  if (!isNonNegativeInteger(raw.afterSyncId)) return { ok: false };
  return { ok: true, value: { epoch: raw.epoch, afterSyncId: raw.afterSyncId } };
}

function parsePage(raw: unknown): { ok: true; value: SyncPageRequest | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false };
  const direction = raw.direction;
  if (direction !== 'tail' && direction !== 'after' && direction !== 'before') return { ok: false };
  if (raw.cursor !== undefined && !isNonNegativeInteger(raw.cursor)) return { ok: false };
  if (raw.limit !== undefined && (!Number.isSafeInteger(raw.limit) || (raw.limit as number) < 1)) {
    return { ok: false };
  }
  const page: SyncPageRequest = {
    direction,
    ...(raw.cursor !== undefined ? { cursor: raw.cursor } : {}),
    ...(raw.limit !== undefined ? { limit: raw.limit as number } : {}),
  };
  return { ok: true, value: page };
}

/** Structural validation of a sync request envelope; resource-specific args stay opaque. */
export function parseSyncRequest(raw: Record<string, unknown>): SyncRequestParse {
  if (!isBoundedString(raw.requestId, RUNTIME_REQUEST_ID_MAX_LENGTH)) return { ok: false };
  if (!Object.hasOwn(raw, 'args') || raw.args === undefined) return { ok: false };
  const subscribe = parseSubscribe(raw.subscribe);
  if (!subscribe.ok) return { ok: false };
  const sync = parseCursor(raw.sync);
  if (!sync.ok) return { ok: false };
  const page = parsePage(raw.page);
  if (!page.ok) return { ok: false };
  const request: SyncRequest<unknown, SyncPageRequest> = {
    requestId: raw.requestId,
    args: raw.args,
    ...(subscribe.value !== undefined ? { subscribe: subscribe.value } : {}),
    ...(sync.value !== undefined ? { sync: sync.value } : {}),
    ...(page.value !== undefined ? { page: page.value } : {}),
  };
  return { ok: true, request };
}

/** Structural validation of a transaction request before it reaches the shared handler. */
export function parseTransactionRequest(
  raw: Record<string, unknown>,
): ParsedTransaction | undefined {
  if (!isBoundedString(raw.requestId, RUNTIME_REQUEST_ID_MAX_LENGTH)) return undefined;
  if (!isBoundedString(raw.clientId, RUNTIME_CLIENT_ID_MAX_LENGTH)) return undefined;
  if (!isNonNegativeInteger(raw.transactionId)) return undefined;
  if (raw.baseSyncId !== undefined && !isNonNegativeInteger(raw.baseSyncId)) return undefined;
  if (!Object.hasOwn(raw, 'args') || raw.args === undefined) return undefined;
  if (!Object.hasOwn(raw, 'intent') || raw.intent === undefined) return undefined;
  return {
    requestId: raw.requestId,
    clientId: raw.clientId,
    transactionId: raw.transactionId,
    ...(raw.baseSyncId !== undefined ? { baseSyncId: raw.baseSyncId } : {}),
    args: raw.args,
    intent: raw.intent,
  };
}

/** Registry and per-connection dispatch for authenticated runtime messages. */
export class RuntimeDispatcher {
  private readonly delivery: InMemorySyncDelivery;
  private readonly handleSettings: RuntimeDispatcherOptions['handleSettings'];
  private readonly onShutdown: (() => void | Promise<void>) | undefined;
  private shutdownRequested = false;
  private readonly maxResourceRoutes: number;
  private readonly maxTransactionRoutes: number;
  private readonly transactionCoordinator: SyncTransactionCoordinator;
  private readonly now: () => number;
  private readonly resolveConnectionIdentity: (
    connection: RuntimeConnectionPort,
  ) => RuntimeConnectionIdentity;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly resources = new Map<string, ResourceEntry>();
  private readonly transactions = new Map<string, TransactionEntry>();
  private readonly routeTypes = new Set<string>();
  private closed = false;
  private readonly reservedTypes = new Set<string>([
    ...RUNTIME_MESSAGE_TYPES,
    LLM_SETTINGS_REQUEST_TYPE,
    LLM_SETTINGS_RESPONSE_TYPE,
  ]);

  constructor(options: RuntimeDispatcherOptions) {
    if (!options.delivery) throw new TypeError('RuntimeDispatcher requires a delivery router');
    if (typeof options.handleSettings !== 'function') {
      throw new TypeError('RuntimeDispatcher requires a settings handler');
    }
    this.delivery = options.delivery;
    this.handleSettings = options.handleSettings;
    this.onShutdown = options.onShutdown;
    this.maxResourceRoutes = this.positiveBound(
      options.maxResourceRoutes,
      DEFAULT_MAX_RESOURCE_ROUTES,
      'maxResourceRoutes',
    );
    this.maxTransactionRoutes = this.positiveBound(
      options.maxTransactionRoutes,
      DEFAULT_MAX_TRANSACTION_ROUTES,
      'maxTransactionRoutes',
    );
    this.transactionCoordinator = createSyncTransactionCoordinator(options.transactionLimits);
    this.now = options.now ?? Date.now;
    this.resolveConnectionIdentity =
      options.resolveConnectionIdentity ??
      (() => ({ callerId: LOCAL_RUNTIME_CALLER_ID, admin: true }));
    this.onError =
      options.onError ?? ((error) => console.error('[ophinion/daemon] runtime error', error));
  }

  private positiveBound(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved < 1) {
      throw new RangeError(`${name} must be a positive integer`);
    }
    return resolved;
  }

  private report(error: unknown, context: string): void {
    try {
      this.onError(error, context);
    } catch (reporterError) {
      console.error('[ophinion/daemon] runtime error reporter failed', reporterError);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SyncDomainError({ code: 'unavailable', message: 'Runtime is shut down' });
    }
  }

  private registerTypes(types: readonly (string | undefined)[]): void {
    for (const type of types) {
      if (type === undefined) continue;
      if (this.reservedTypes.has(type) || this.routeTypes.has(type)) {
        throw new SyncDomainError({
          code: 'conflict',
          message: `Route ${type} conflicts with an existing route`,
          domainCode: 'runtime.route_conflict',
        });
      }
    }
    for (const type of types) {
      if (type !== undefined) this.routeTypes.add(type);
    }
  }

  registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
    options: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
  ): void {
    this.assertOpen();
    if (this.resources.size >= this.maxResourceRoutes) {
      throw new SyncDomainError({
        code: 'too_large',
        message: 'Sync resource route limit reached',
      });
    }
    const { resource } = options;
    this.registerTypes([resource.requestType, resource.responseType, resource.updateType]);
    const entry: ResourceEntry = {
      resource: resource as unknown as StoredResource,
      backend: options.backend as unknown as StoredBackend,
      ...(options.authorize
        ? {
            authorize: options.authorize as (
              args: unknown,
              identity: RuntimeConnectionIdentity,
            ) => void | Promise<void>,
          }
        : {}),
      ...(options.allow
        ? {
            allow: options.allow as (args: unknown, identity: RuntimeConnectionIdentity) => boolean,
          }
        : {}),
      ...(options.projectResponse
        ? {
            projectResponse: options.projectResponse as ResourceEntry['projectResponse'],
          }
        : {}),
      ...(options.projectLive
        ? { projectLive: options.projectLive as ResourceEntry['projectLive'] }
        : {}),
      ...(options.maxBufferedFrames !== undefined
        ? { maxBufferedFrames: options.maxBufferedFrames }
        : {}),
      ...(options.maxBufferedBytes !== undefined
        ? { maxBufferedBytes: options.maxBufferedBytes }
        : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.maxPageSize !== undefined ? { maxPageSize: options.maxPageSize } : {}),
    };
    this.resources.set(resource.requestType, entry);
  }

  registerTransaction<TArgs, TIntent>(options: RegisterTransactionOptions<TArgs, TIntent>): void {
    this.assertOpen();
    if (this.transactions.size >= this.maxTransactionRoutes) {
      throw new SyncDomainError({
        code: 'too_large',
        message: 'Sync transaction route limit reached',
      });
    }
    const { transaction } = options;
    this.registerTypes([transaction.requestType, transaction.responseType]);
    const handler = this.transactionCoordinator.createHandler<unknown, unknown>({
      transaction: { responseType: transaction.responseType },
      authorize: (request) =>
        options.authorize
          ? options.authorize(request as unknown as SyncTransactionRequest<TArgs, TIntent>)
          : undefined,
      commit: (request, context) =>
        options.commit(request as unknown as SyncTransactionRequest<TArgs, TIntent>, context),
      ...(options.resolveReceipt ? { resolveReceipt: options.resolveReceipt } : {}),
      ...(options.isSessionRetired ? { isSessionRetired: options.isSessionRetired } : {}),
      onError: (error) => this.report(error, `transaction:${transaction.requestType}`),
    });
    this.transactions.set(transaction.requestType, { handler });
  }

  /** Fences a client session so late deliveries never re-execute or resurrect its outcomes. */
  retireSession(clientId: string): void {
    this.transactionCoordinator.retireSession(clientId);
  }

  /** Closes transaction handlers and rejects later dispatch/registration. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.transactions.values()) entry.handler.close();
    this.transactionCoordinator.close();
  }

  async dispatch(connection: RuntimeConnectionPort, message: unknown): Promise<void> {
    const requestId = extractRequestId(message);
    if (this.closed) {
      sendRuntimeError(
        connection,
        requestId,
        createSyncErrorEnvelope({ code: 'unavailable', message: 'Runtime is shut down' }),
      );
      return;
    }
    if (!connection.authenticated) {
      sendRuntimeError(
        connection,
        requestId,
        createSyncErrorEnvelope({ code: 'unauthorized', message: 'Authentication required' }),
      );
      return;
    }
    if (!isRecord(message) || !isBoundedString(message.type, 128)) {
      sendRuntimeError(connection, requestId, invalidRequestEnvelope());
      return;
    }
    const type = message.type;
    try {
      if (type === RUNTIME_PING_TYPE) {
        this.handlePing(connection, message);
        return;
      }
      if (type === RUNTIME_UNSUBSCRIBE_TYPE) {
        await this.handleUnsubscribe(connection, message);
        return;
      }
      if (type === RUNTIME_SHUTDOWN_TYPE) {
        this.handleShutdown(connection, message);
        return;
      }
      if (type === RUNTIME_HELLO_TYPE) {
        sendRuntimeError(
          connection,
          requestId,
          createSyncErrorEnvelope({
            code: 'invalid_request',
            message: 'Connection is already authenticated',
          }),
        );
        return;
      }
      if (type === LLM_SETTINGS_REQUEST_TYPE) {
        await this.handleSettingsRequest(connection, message);
        return;
      }
      const resource = this.resources.get(type);
      if (resource) {
        await this.handleSyncRequest(connection, resource, message);
        return;
      }
      const transaction = this.transactions.get(type);
      if (transaction) {
        await this.handleTransaction(connection, transaction, message);
        return;
      }
      sendRuntimeError(connection, requestId, invalidRequestEnvelope());
    } catch (error) {
      this.report(
        error,
        requestId === undefined ? `dispatch:${type}` : `dispatch:${type}:${requestId}`,
      );
      sendRuntimeError(connection, requestId, toInternalErrorEnvelope());
    }
  }

  private handlePing(connection: RuntimeConnectionPort, message: Record<string, unknown>): void {
    const parsed = RuntimePingSchema.safeParse(message);
    if (!parsed.success) {
      sendRuntimeError(connection, extractRequestId(message), invalidRequestEnvelope());
      return;
    }
    connection.send({
      type: RUNTIME_PONG_TYPE,
      payload: {
        requestId: parsed.data.requestId,
        ...(parsed.data.sentAt !== undefined ? { sentAt: parsed.data.sentAt } : {}),
        receivedAt: new Date(this.now()).toISOString(),
      },
    });
  }

  private async handleUnsubscribe(
    connection: RuntimeConnectionPort,
    message: Record<string, unknown>,
  ): Promise<void> {
    const parsed = RuntimeUnsubscribeSchema.safeParse(message);
    if (!parsed.success) {
      sendRuntimeError(connection, extractRequestId(message), invalidRequestEnvelope());
      return;
    }
    const owner = this.delivery
      .owners(connection)
      .find(
        (candidate) =>
          candidate.responseId === parsed.data.subscriptionId ||
          candidate.id === parsed.data.subscriptionId,
      );
    if (owner === undefined) {
      sendRuntimeError(
        connection,
        parsed.data.requestId,
        createSyncErrorEnvelope({ code: 'not_found', message: 'Subscription not found' }),
      );
      return;
    }
    await owner.release();
    connection.send({
      type: RUNTIME_UNSUBSCRIBE_RESPONSE_TYPE,
      payload: { requestId: parsed.data.requestId, released: true },
    });
  }

  private handleShutdown(
    connection: RuntimeConnectionPort,
    message: Record<string, unknown>,
  ): void {
    const parsed = RuntimeShutdownSchema.safeParse(message);
    if (!parsed.success) {
      sendRuntimeError(connection, extractRequestId(message), invalidRequestEnvelope());
      return;
    }
    connection.send({
      type: RUNTIME_SHUTDOWN_RESPONSE_TYPE,
      payload: { requestId: parsed.data.requestId, shuttingDown: true },
    });
    if (this.onShutdown === undefined || this.shutdownRequested) return;
    this.shutdownRequested = true;
    // Trigger teardown after the dispatch frame settles so server.stop() never waits on itself.
    void Promise.resolve()
      .then(() => this.onShutdown?.())
      .catch((error: unknown) => this.report(error, 'shutdown'));
  }

  private async handleSettingsRequest(
    connection: RuntimeConnectionPort,
    message: Record<string, unknown>,
  ): Promise<void> {
    const response = await this.handleSettings(message, this.resolveConnectionIdentity(connection));
    if (!isRecord(response)) {
      throw new Error('Settings handler returned a non-object response');
    }
    connection.send({ type: LLM_SETTINGS_RESPONSE_TYPE, payload: response });
  }

  private async handleSyncRequest(
    connection: RuntimeConnectionPort,
    entry: ResourceEntry,
    message: Record<string, unknown>,
  ): Promise<void> {
    const parsed = parseSyncRequest(message);
    if (!parsed.ok) {
      sendRuntimeError(connection, extractRequestId(message), invalidRequestEnvelope());
      return;
    }
    const request = parsed.request;
    const identity = this.resolveConnectionIdentity(connection);
    const emitForSource = (outbound: SyncDeliveryMessage, source?: object): void => {
      if (source === undefined || source === connection) connection.send(outbound);
      else this.delivery.emitForSource(outbound, source);
    };
    await handleSyncRequest<unknown, unknown, unknown, unknown, SyncPageRequest>({
      resource: entry.resource,
      backend: entry.backend,
      delivery: this.delivery,
      emitForSource,
      request,
      sourceSocket: connection,
      authorize: async (args) => {
        if (!connection.isOpen) {
          throw new SyncDomainError({ code: 'unavailable', message: 'Connection is closed' });
        }
        if (entry.authorize) await entry.authorize(args, identity);
        if (!connection.isOpen) {
          throw new SyncDomainError({ code: 'unavailable', message: 'Connection is closed' });
        }
      },
      ...(entry.allow ? { allow: (args: unknown) => entry.allow!(args, identity) } : {}),
      ...(entry.projectResponse ? { projectResponse: entry.projectResponse } : {}),
      ...(entry.projectLive ? { projectLive: entry.projectLive } : {}),
      ...(entry.maxBufferedFrames !== undefined
        ? { maxBufferedFrames: entry.maxBufferedFrames }
        : {}),
      ...(entry.maxBufferedBytes !== undefined ? { maxBufferedBytes: entry.maxBufferedBytes } : {}),
      ...(entry.maxResponseBytes !== undefined ? { maxResponseBytes: entry.maxResponseBytes } : {}),
      ...(entry.maxPageSize !== undefined ? { maxPageSize: entry.maxPageSize } : {}),
      onError: (error) => this.report(error, `sync:${entry.resource.prefix}`),
    });
  }

  private async handleTransaction(
    connection: RuntimeConnectionPort,
    entry: TransactionEntry,
    message: Record<string, unknown>,
  ): Promise<void> {
    const request = parseTransactionRequest(message);
    if (request === undefined) {
      sendRuntimeError(connection, extractRequestId(message), invalidRequestEnvelope());
      return;
    }
    const envelope: SyncTransactionEnvelope = await entry.handler.handle({
      requestId: request.requestId,
      clientId: request.clientId,
      transactionId: request.transactionId,
      ...(request.baseSyncId !== undefined ? { baseSyncId: request.baseSyncId } : {}),
      args: request.args,
      intent: request.intent,
    });
    connection.send(envelope);
  }
}

export function createRuntimeDispatcher(options: RuntimeDispatcherOptions): RuntimeDispatcher {
  return new RuntimeDispatcher(options);
}
