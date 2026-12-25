import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { SYNC_ERROR_DETAILS_MAX_ENTRIES, isSyncErrorCode } from '@ophinion/protocol/sync/errors';
import type {
  SyncErrorDetails,
  SyncErrorEnvelope,
  SyncTransactionResponse,
} from '@ophinion/protocol/sync/descriptor';
import type {
  SyncTransactionDescriptor,
  SyncTransactionRequest,
  SyncTransactionStatus,
} from '@ophinion/protocol/sync/transaction';
import { SyncDomainError, toInternalErrorEnvelope, toSyncErrorEnvelope } from './errors.js';

export interface SyncTransactionEnvelope {
  type: string;
  payload: SyncTransactionResponse;
}

/** Outcome of a domain commit callback. */
export type SyncTransactionCommitResult =
  | { status: 'accepted'; syncId: number }
  | { status: 'rejected'; error: SyncDomainError | SyncErrorEnvelope };

/** Client session and transaction identity shared by every durable receipt. */
export interface SyncTransactionCommitIdentity {
  clientId: string;
  transactionId: number;
}

/**
 * Canonical commit identity computed once by the coordinator and handed to the domain commit:
 * `binding` is the SHA-256 hex digest over route, base position, args and intent.
 */
export interface SyncTransactionCommitContext {
  identity: SyncTransactionCommitIdentity;
  route: string;
  binding: string;
}

export interface TransactionBindingInput {
  route: string;
  baseSyncId?: number | null;
  args: unknown;
  intent: unknown;
}

/** Outcome of a durable receipt lookup for a retried identity. */
export type SyncTransactionReplayResult =
  | { status: 'found'; outcome: SyncTransactionCommitResult }
  | { status: 'binding_mismatch' }
  | { status: 'not_found' };

export type SyncTransactionReplayQuery = SyncTransactionCommitContext;

export type SyncTransactionReceiptResolver = (
  query: SyncTransactionReplayQuery,
) => SyncTransactionReplayResult | Promise<SyncTransactionReplayResult>;

export interface SyncTransactionRouteOptions<TArgs, TIntent> {
  /** Any descriptor-shaped target; only `responseType` is used for the envelope type and binding. */
  transaction: Pick<SyncTransactionDescriptor<string, TArgs, TIntent>, 'responseType'>;
  /** Throws or returns a rejection envelope when the client may not submit. */
  authorize: (
    request: SyncTransactionRequest<TArgs, TIntent>,
  ) => void | SyncErrorEnvelope | Promise<void | SyncErrorEnvelope>;
  /** Applies the intent at most once; may throw `SyncDomainError` or return a rejection. */
  commit: (
    request: SyncTransactionRequest<TArgs, TIntent>,
    context: SyncTransactionCommitContext,
  ) => SyncTransactionCommitResult | Promise<SyncTransactionCommitResult>;
  /**
   * Durable receipt lookup consulted before expiring or re-executing an identity that is not
   * pending or remembered in memory. Enables replay after eviction, restart and retirement.
   */
  resolveReceipt?: SyncTransactionReceiptResolver;
  /**
   * Durable retirement check consulted when no receipt exists. A retired session without proof
   * is rejected explicitly instead of executing fresh work.
   */
  isSessionRetired?: (clientId: string) => boolean | Promise<boolean>;
  /** Structured log sink for unexpected failures. */
  onError?: (error: unknown) => void;
}

/** Bounds shared by every transaction route attached to one coordinator. */
export interface SyncTransactionCoordinatorOptions {
  /** Maximum pending identities awaiting commit. Default 1,024. */
  maxPendingEntries?: number;
  /** Maximum deliveries attached to one pending identity, including its first delivery. Default 32. */
  maxWaitersPerTransaction?: number;
  /** Global maximum completed outcomes retained across sessions. Default 4,096. */
  maxCompletedEntries?: number;
  /** Global out-of-order tombstone budget and per-session window size. Default 4,096. */
  maxExpiredEntries?: number;
  /** Maximum active client sessions. Default 1,024. */
  maxSessions?: number;
  /** Maximum opaque retired session tombstones retained separately from active capacity. Defaults to maxSessions. */
  maxRetiredSessions?: number;
  /** Maximum wait for one transaction commit before settling waiters with `timeout`. Default 30,000. */
  commitTimeoutMs?: number;
}

export interface SyncTransactionHandlerOptions<TArgs, TIntent>
  extends SyncTransactionRouteOptions<TArgs, TIntent>, SyncTransactionCoordinatorOptions {}

export interface SyncTransactionHandler<TArgs, TIntent> {
  handle(request: SyncTransactionRequest<TArgs, TIntent>): Promise<SyncTransactionEnvelope>;
  /** Stops accepting deliveries on this handler. Shared coordinator state remains live. */
  close(): void;
}

export interface SyncTransactionCoordinator {
  /** Binds one route to the coordinator's shared identity and outcome window. */
  createHandler<TArgs = unknown, TIntent = unknown>(
    options: SyncTransactionRouteOptions<TArgs, TIntent>,
  ): SyncTransactionHandler<TArgs, TIntent>;
  /** Permanently fences a client session; late deliveries never re-execute or resurrect it. */
  retireSession(clientId: string): void;
  /** Settles pending waiters and rejects later deliveries; clears all session state. */
  close(): void;
}

interface CanonicalOutcome {
  status: SyncTransactionStatus;
  syncId: number | null;
  error: SyncErrorEnvelope | null;
}

interface SessionState {
  readonly clientId: string;
  readonly completed: Map<number, CompletedEntry>;
  readonly expired: Map<number, string>;
  floor: number;
  maxSeen: number;
  pending: number;
  retired: boolean;
}

interface PendingEntry {
  readonly session: SessionState;
  readonly transactionId: number;
  readonly fingerprint: string;
  /** Receipt-backed routes may retry retryable rejections without re-running committed work. */
  readonly receiptBacked: boolean;
  waiters: number;
  promise: Promise<CanonicalOutcome>;
  settle: (outcome: CanonicalOutcome) => void;
  cancelTimer: () => void;
}

interface CompletedEntry {
  fingerprint: string;
  response: CanonicalOutcome;
}

interface OrderedEntry {
  session: SessionState;
  transactionId: number;
  fingerprint: string;
}

interface RouteState<TArgs, TIntent> {
  options: SyncTransactionRouteOptions<TArgs, TIntent>;
  reportError: (error: unknown) => void;
  closed: boolean;
}

const DEFAULT_MAX_PENDING_ENTRIES = 1024;
const DEFAULT_MAX_WAITERS_PER_TRANSACTION = 32;
const DEFAULT_MAX_COMPLETED_ENTRIES = 4096;
const DEFAULT_MAX_EXPIRED_ENTRIES = 4096;
const DEFAULT_MAX_SESSIONS = 1024;
const DEFAULT_COMMIT_TIMEOUT_MS = 30_000;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_CLIENT_ID_LENGTH = 128;
const MAX_CANONICAL_DEPTH = 32;
const MAX_CANONICAL_CHARS = 64 * 1024;

function identityKey(clientId: string, transactionId: number): string {
  return JSON.stringify([clientId, transactionId]);
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new SyncDomainError({
      code: 'too_large',
      message: 'Transaction payload nesting exceeds the configured limit',
    });
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  let result: string;
  if (Array.isArray(value)) {
    result = `[${value.map((entry) => canonicalJson(entry, depth + 1)).join(',')}]`;
  } else {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(entry, depth + 1)}`);
    }
    result = `{${parts.join(',')}}`;
  }
  if (result.length > MAX_CANONICAL_CHARS) {
    throw new SyncDomainError({
      code: 'too_large',
      message: 'Transaction payload exceeds the configured size limit',
    });
  }
  return result;
}

/** Canonical SHA-256 binding of one route, base position and request payload. */
export function transactionBindingFingerprint(input: TransactionBindingInput): string {
  const canonical = canonicalJson({
    route: input.route,
    baseSyncId: input.baseSyncId ?? null,
    args: input.args,
    intent: input.intent,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function validateRequest(request: unknown): SyncDomainError | null {
  if (typeof request !== 'object' || request === null) {
    return new SyncDomainError({ code: 'invalid_request', message: 'Request must be an object' });
  }
  const record = request as Record<string, unknown>;
  if (
    typeof record.requestId !== 'string' ||
    record.requestId.length === 0 ||
    record.requestId.length > MAX_REQUEST_ID_LENGTH
  ) {
    return new SyncDomainError({ code: 'invalid_request', message: 'requestId is required' });
  }
  if (
    typeof record.clientId !== 'string' ||
    record.clientId.length === 0 ||
    record.clientId.length > MAX_CLIENT_ID_LENGTH
  ) {
    return new SyncDomainError({ code: 'invalid_request', message: 'clientId is required' });
  }
  if (!Number.isSafeInteger(record.transactionId) || (record.transactionId as number) < 0) {
    return new SyncDomainError({
      code: 'invalid_request',
      message: 'transactionId must be a non-negative integer',
    });
  }
  if (
    record.baseSyncId !== undefined &&
    (!Number.isSafeInteger(record.baseSyncId) || (record.baseSyncId as number) < 0)
  ) {
    return new SyncDomainError({
      code: 'invalid_request',
      message: 'baseSyncId must be a non-negative integer',
    });
  }
  return null;
}

function normalizeDetails(raw: unknown): SyncErrorDetails | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const details: SyncErrorDetails = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= SYNC_ERROR_DETAILS_MAX_ENTRIES) break;
    if (key.length === 0) continue;
    const valid =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      value === null ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!valid) continue;
    details[key] = value as SyncErrorDetails[string];
    count += 1;
  }
  return count > 0 ? details : undefined;
}

/** Bounds untrusted domain and plugin envelopes through the protocol-safe mapping. */
function envelopeFrom(error: SyncDomainError | SyncErrorEnvelope): SyncErrorEnvelope {
  if (error instanceof SyncDomainError) return toSyncErrorEnvelope(error);
  const raw = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const code = typeof raw.code === 'string' && isSyncErrorCode(raw.code) ? raw.code : 'internal';
  const message =
    typeof raw.message === 'string' && raw.message.length > 0 ? raw.message : 'Request failed';
  const domainCode =
    typeof raw.domainCode === 'string' && raw.domainCode.length > 0 ? raw.domainCode : undefined;
  const details = normalizeDetails(raw.details);
  return toSyncErrorEnvelope(
    new SyncDomainError({
      code,
      message,
      ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
      ...(domainCode !== undefined ? { domainCode } : {}),
      ...(details !== undefined ? { details } : {}),
    }),
  );
}

function positiveBound(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return resolved;
}

const CLOSED_ERROR = new SyncDomainError({
  code: 'unavailable',
  message: 'Transaction handler is closed',
});

const CONFLICT_ERROR = new SyncDomainError({
  code: 'conflict',
  message: 'Transaction id reused with a different request binding',
  domainCode: 'sync.transaction_conflict',
});

const EXPIRED_ERROR = new SyncDomainError({
  code: 'conflict',
  message: 'Transaction id expired from the session replay window',
  domainCode: 'sync.transaction_expired',
});

const PENDING_LIMIT_ERROR = new SyncDomainError({
  code: 'unavailable',
  message: 'Too many pending transactions',
  domainCode: 'sync.transaction_pending_limit',
});

const WAITER_LIMIT_ERROR = new SyncDomainError({
  code: 'unavailable',
  message: 'Too many concurrent deliveries for a pending transaction',
  domainCode: 'sync.transaction_waiter_limit',
});

const SESSION_LIMIT_ERROR = new SyncDomainError({
  code: 'unavailable',
  message: 'Transaction session capacity reached; retire a session or restart the runtime',
  retryable: false,
  domainCode: 'sync.transaction_session_limit',
});

const SESSION_RETIRED_ERROR = new SyncDomainError({
  code: 'conflict',
  message: 'Transaction session is retired',
  domainCode: 'sync.transaction_session_retired',
});

const REENTRANT_ERROR = new SyncDomainError({
  code: 'conflict',
  message: 'Reentrant delivery for a transaction already executing',
  domainCode: 'sync.transaction_reentrant',
});

const TIMEOUT_ERROR = new SyncDomainError({
  code: 'timeout',
  message: 'Transaction commit timed out',
  domainCode: 'sync.transaction_timeout',
});

class TransactionCoordinator implements SyncTransactionCoordinator {
  private readonly maxPendingEntries: number;
  private readonly maxWaitersPerTransaction: number;
  private readonly maxCompletedEntries: number;
  private readonly maxExpiredEntries: number;
  private readonly maxSessions: number;
  private readonly maxRetiredSessions: number;
  private readonly commitTimeoutMs: number;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly retiredSessions = new Set<string>();
  private readonly completedOrder = new Map<string, OrderedEntry>();
  private readonly expiredOrder = new Map<string, OrderedEntry>();
  private readonly active = new AsyncLocalStorage<ReadonlySet<string>>();
  private closed = false;

  constructor(options: SyncTransactionCoordinatorOptions = {}) {
    this.maxPendingEntries = positiveBound(
      options.maxPendingEntries,
      DEFAULT_MAX_PENDING_ENTRIES,
      'maxPendingEntries',
    );
    this.maxWaitersPerTransaction = positiveBound(
      options.maxWaitersPerTransaction,
      DEFAULT_MAX_WAITERS_PER_TRANSACTION,
      'maxWaitersPerTransaction',
    );
    this.maxCompletedEntries = positiveBound(
      options.maxCompletedEntries,
      DEFAULT_MAX_COMPLETED_ENTRIES,
      'maxCompletedEntries',
    );
    this.maxExpiredEntries = positiveBound(
      options.maxExpiredEntries,
      DEFAULT_MAX_EXPIRED_ENTRIES,
      'maxExpiredEntries',
    );
    this.maxSessions = positiveBound(options.maxSessions, DEFAULT_MAX_SESSIONS, 'maxSessions');
    this.maxRetiredSessions = positiveBound(
      options.maxRetiredSessions,
      this.maxSessions,
      'maxRetiredSessions',
    );
    this.commitTimeoutMs = positiveBound(
      options.commitTimeoutMs,
      DEFAULT_COMMIT_TIMEOUT_MS,
      'commitTimeoutMs',
    );
  }

  createHandler<TArgs = unknown, TIntent = unknown>(
    options: SyncTransactionRouteOptions<TArgs, TIntent>,
  ): SyncTransactionHandler<TArgs, TIntent> {
    const reporter =
      options.onError ??
      ((error: unknown): void => {
        console.error('[ophinion/daemon] sync transaction failed', error);
      });
    const reportError = (error: unknown): void => {
      try {
        reporter(error);
      } catch (reporterError) {
        console.error('[ophinion/daemon] sync transaction error reporter failed', reporterError);
      }
    };
    const route: RouteState<TArgs, TIntent> = { options, reportError, closed: false };
    return {
      handle: (request) => this.handle(route, request),
      close: () => {
        route.closed = true;
      },
    };
  }

  retireSession(clientId: string): void {
    if (this.closed) return;
    const active = this.sessions.get(clientId);
    if (active) {
      if (!this.retireActiveSession(active)) throw SESSION_LIMIT_ERROR;
      return;
    }
    if (this.retiredSessions.has(clientId)) return;
    if (this.retiredSessions.size >= this.maxRetiredSessions) throw SESSION_LIMIT_ERROR;
    this.retiredSessions.add(clientId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const closedOutcome: CanonicalOutcome = {
      status: 'rejected',
      syncId: null,
      error: toSyncErrorEnvelope(CLOSED_ERROR),
    };
    for (const entry of this.pending.values()) {
      entry.cancelTimer();
      entry.settle(closedOutcome);
    }
    this.pending.clear();
    this.sessions.clear();
    this.retiredSessions.clear();
    this.completedOrder.clear();
    this.expiredOrder.clear();
  }

  private sessionFor(clientId: string): SessionState | SyncDomainError {
    if (this.retiredSessions.has(clientId)) return SESSION_RETIRED_ERROR;
    const existing = this.sessions.get(clientId);
    if (existing) {
      this.sessions.delete(clientId);
      this.sessions.set(clientId, existing);
      return existing;
    }
    if (this.sessions.size >= this.maxSessions) return SESSION_LIMIT_ERROR;
    const session: SessionState = {
      clientId,
      completed: new Map(),
      expired: new Map(),
      floor: -1,
      maxSeen: -1,
      pending: 0,
      retired: false,
    };
    this.sessions.set(clientId, session);
    return session;
  }

  private retireActiveSession(session: SessionState): boolean {
    if (this.retiredSessions.size >= this.maxRetiredSessions) return false;
    this.removeSessionEntries(session);
    this.sessions.delete(session.clientId);
    session.retired = true;
    this.retiredSessions.add(session.clientId);
    return true;
  }

  private removeSessionEntries(session: SessionState): void {
    for (const transactionId of session.completed.keys()) {
      this.completedOrder.delete(identityKey(session.clientId, transactionId));
    }
    for (const transactionId of session.expired.keys()) {
      this.expiredOrder.delete(identityKey(session.clientId, transactionId));
    }
    session.completed.clear();
    session.expired.clear();
  }

  private envelope<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent> | undefined,
    outcome: CanonicalOutcome,
  ): SyncTransactionEnvelope {
    return {
      type: route.options.transaction.responseType,
      payload: {
        requestId:
          typeof request?.requestId === 'string' &&
          request.requestId.length <= MAX_REQUEST_ID_LENGTH
            ? request.requestId
            : '',
        transactionId:
          typeof request?.transactionId === 'number' &&
          Number.isSafeInteger(request.transactionId) &&
          request.transactionId >= 0
            ? request.transactionId
            : 0,
        status: outcome.status,
        syncId: outcome.syncId,
        error: outcome.error,
      },
    };
  }

  private reject<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent> | undefined,
    error: SyncDomainError | SyncErrorEnvelope,
  ): SyncTransactionEnvelope {
    return this.envelope(route, request, {
      status: 'rejected',
      syncId: null,
      error: envelopeFrom(error),
    });
  }

  private fingerprintFor<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
  ): { fingerprint: string } | { rejection: SyncErrorEnvelope } {
    try {
      return {
        fingerprint: transactionBindingFingerprint({
          route: route.options.transaction.responseType,
          baseSyncId: request.baseSyncId ?? null,
          args: request.args,
          intent: request.intent,
        }),
      };
    } catch (error) {
      if (error instanceof SyncDomainError) return { rejection: toSyncErrorEnvelope(error) };
      route.reportError(error);
      return { rejection: toInternalErrorEnvelope() };
    }
  }

  private async authorizeFor<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
  ): Promise<SyncErrorEnvelope | null> {
    try {
      const denied = await route.options.authorize(request);
      return denied ? envelopeFrom(denied) : null;
    } catch (error) {
      if (error instanceof SyncDomainError) return toSyncErrorEnvelope(error);
      route.reportError(error);
      return toInternalErrorEnvelope();
    }
  }

  private async handle<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
  ): Promise<SyncTransactionEnvelope> {
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);
    const invalid = validateRequest(request);
    if (invalid) return this.reject(route, request, invalid);

    const computed = this.fingerprintFor(route, request);
    if ('rejection' in computed) return this.reject(route, request, computed.rejection);
    const { fingerprint } = computed;

    // Every delivery is authorized, including replays and deliveries that share pending work.
    const denied = await this.authorizeFor(route, request);
    if (denied) return this.reject(route, request, denied);
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);

    const key = identityKey(request.clientId, request.transactionId);
    if (this.active.getStore()?.has(key)) return this.reject(route, request, REENTRANT_ERROR);

    if (
      route.options.resolveReceipt === undefined &&
      route.options.isSessionRetired === undefined
    ) {
      return this.handleWithoutReceipts(route, request, key, fingerprint);
    }
    return this.handleDurable(route, request, key, fingerprint);
  }

  private async handleWithoutReceipts<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    key: string,
    fingerprint: string,
  ): Promise<SyncTransactionEnvelope> {
    const pending = this.pending.get(key);
    if (pending) {
      if (pending.session.retired || this.retiredSessions.has(request.clientId)) {
        return this.reject(route, request, SESSION_RETIRED_ERROR);
      }
      const resolved = this.sessionFor(request.clientId);
      if (resolved instanceof SyncDomainError) return this.reject(route, request, resolved);
      return this.handleExistingPending(route, request, pending, fingerprint);
    }
    const resolved = this.sessionFor(request.clientId);
    if (resolved instanceof SyncDomainError) return this.reject(route, request, resolved);
    const context = this.contextFor(route, request, fingerprint);
    return this.finishFresh(route, resolved, request, key, fingerprint, context);
  }

  private async handleDurable<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    key: string,
    fingerprint: string,
  ): Promise<SyncTransactionEnvelope> {
    const pending = this.pending.get(key);
    if (pending) {
      if (pending.session.retired || this.retiredSessions.has(request.clientId)) {
        return this.reject(route, request, SESSION_RETIRED_ERROR);
      }
      return this.handleExistingPending(route, request, pending, fingerprint);
    }

    const existing = this.sessions.get(request.clientId);
    const completed = existing
      ? this.lookupCompleted(route, request, existing, key, fingerprint)
      : null;
    if (completed) return completed;

    const context = this.contextFor(route, request, fingerprint);
    if (route.options.resolveReceipt) {
      const replay = await this.resolveDurableReplay(
        route,
        request,
        context,
        existing,
        fingerprint,
      );
      if (replay) return replay;
    }
    const retirement = await this.retiredOutcome(route, request);
    if (retirement) return retirement;
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);

    const resolved = this.sessionFor(request.clientId);
    if (resolved instanceof SyncDomainError) return this.reject(route, request, resolved);
    return this.finishFresh(route, resolved, request, key, fingerprint, context);
  }

  private contextFor<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    fingerprint: string,
  ): SyncTransactionCommitContext {
    return {
      identity: { clientId: request.clientId, transactionId: request.transactionId },
      route: route.options.transaction.responseType,
      binding: fingerprint,
    };
  }

  private lookupCompleted<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    session: SessionState,
    key: string,
    fingerprint: string,
  ): SyncTransactionEnvelope | null {
    const completed = session.completed.get(request.transactionId);
    if (!completed) return null;
    if (completed.fingerprint !== fingerprint) return this.reject(route, request, CONFLICT_ERROR);
    session.completed.delete(request.transactionId);
    session.completed.set(request.transactionId, completed);
    const ordered = this.completedOrder.get(key);
    if (ordered) {
      this.completedOrder.delete(key);
      this.completedOrder.set(key, ordered);
    }
    return this.envelope(route, request, completed.response);
  }

  private async resolveDurableReplay<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    context: SyncTransactionCommitContext,
    existing: SessionState | undefined,
    fingerprint: string,
  ): Promise<SyncTransactionEnvelope | null> {
    let replay: SyncTransactionReplayResult;
    try {
      replay = await route.options.resolveReceipt!(context);
    } catch (error) {
      route.reportError(error);
      return this.reject(route, request, toInternalErrorEnvelope());
    }
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);
    if (replay.status === 'binding_mismatch') return this.reject(route, request, CONFLICT_ERROR);
    if (replay.status !== 'found') return null;
    const outcome = this.replayOutcome(route, replay.outcome);
    if (existing && !existing.retired) {
      this.admit(existing, request.transactionId);
      // Retryable rejections are not final: a retry must resolve or execute again.
      if (outcome.status === 'accepted' || !outcome.error?.retryable) {
        this.rememberCompleted(existing, request.transactionId, { fingerprint, response: outcome });
      }
    }
    return this.envelope(route, request, outcome);
  }

  private async retiredOutcome<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
  ): Promise<SyncTransactionEnvelope | null> {
    if (this.retiredSessions.has(request.clientId)) {
      return this.reject(route, request, SESSION_RETIRED_ERROR);
    }
    if (!route.options.isSessionRetired) return null;
    let retired: boolean;
    try {
      retired = await route.options.isSessionRetired(request.clientId);
    } catch (error) {
      route.reportError(error);
      return this.reject(route, request, toInternalErrorEnvelope());
    }
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);
    if (!retired) return null;
    const active = this.sessions.get(request.clientId);
    if (active) {
      this.removeSessionEntries(active);
      this.sessions.delete(request.clientId);
      active.retired = true;
    }
    if (this.retiredSessions.size < this.maxRetiredSessions) {
      this.retiredSessions.add(request.clientId);
    }
    return this.reject(route, request, SESSION_RETIRED_ERROR);
  }

  private async finishFresh<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    session: SessionState,
    request: SyncTransactionRequest<TArgs, TIntent>,
    key: string,
    fingerprint: string,
    context: SyncTransactionCommitContext,
  ): Promise<SyncTransactionEnvelope> {
    if (this.closed || route.closed) return this.reject(route, request, CLOSED_ERROR);
    if (session.retired || this.retiredSessions.has(session.clientId)) {
      return this.reject(route, request, SESSION_RETIRED_ERROR);
    }
    // Another delivery may have reserved this identity while a durable lookup was awaited.
    const pending = this.pending.get(key);
    if (pending) return this.handleExistingPending(route, request, pending, fingerprint);
    const remembered = this.lookupRemembered(
      route,
      request,
      session,
      key,
      request.transactionId,
      fingerprint,
    );
    if (remembered) return remembered;
    if (request.transactionId <= session.floor) {
      return this.reject(route, request, EXPIRED_ERROR);
    }
    if (this.pending.size >= this.maxPendingEntries) {
      return this.reject(route, request, PENDING_LIMIT_ERROR);
    }
    this.admit(session, request.transactionId);
    const outcome = await this.reserve(route, session, request, key, fingerprint, context);
    return this.envelope(route, request, outcome);
  }

  /** Bounds and validates a durable receipt outcome before it reaches the wire. */
  private replayOutcome<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    replay: SyncTransactionCommitResult,
  ): CanonicalOutcome {
    if (replay.status === 'accepted') {
      if (!Number.isSafeInteger(replay.syncId) || replay.syncId < 0) {
        route.reportError(new Error('Durable receipt returned an invalid syncId'));
        return { status: 'rejected', syncId: null, error: toInternalErrorEnvelope() };
      }
      return { status: 'accepted', syncId: replay.syncId, error: null };
    }
    return { status: 'rejected', syncId: null, error: envelopeFrom(replay.error) };
  }

  private async handleExistingPending<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    pending: PendingEntry,
    fingerprint: string,
  ): Promise<SyncTransactionEnvelope> {
    if (pending.fingerprint !== fingerprint) return this.reject(route, request, CONFLICT_ERROR);
    if (pending.waiters >= this.maxWaitersPerTransaction) {
      return this.reject(route, request, WAITER_LIMIT_ERROR);
    }
    pending.waiters += 1;
    const outcome = await pending.promise;
    return this.envelope(route, request, outcome);
  }

  private admit(session: SessionState, transactionId: number): void {
    session.maxSeen = Math.max(session.maxSeen, transactionId);
    const windowFloor = session.maxSeen - this.maxExpiredEntries;
    if (windowFloor <= session.floor) return;
    session.floor = windowFloor;
    this.pruneSessionExpired(session);
  }

  private reserve<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    session: SessionState,
    request: SyncTransactionRequest<TArgs, TIntent>,
    key: string,
    fingerprint: string,
    context: SyncTransactionCommitContext,
  ): Promise<CanonicalOutcome> {
    let settled = false;
    let resolveOutcome!: (outcome: CanonicalOutcome) => void;
    const promise = new Promise<CanonicalOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: CanonicalOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOutcome(outcome);
    };
    timer = setTimeout(() => {
      settle({
        status: 'rejected',
        syncId: null,
        error: toSyncErrorEnvelope(TIMEOUT_ERROR),
      });
    }, this.commitTimeoutMs);
    timer.unref?.();

    const entry: PendingEntry = {
      session,
      transactionId: request.transactionId,
      fingerprint,
      receiptBacked: route.options.resolveReceipt !== undefined,
      waiters: 1,
      promise,
      settle,
      cancelTimer: () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      },
    };
    session.pending += 1;
    this.pending.set(key, entry);

    const parentActive = this.active.getStore();
    const nextActive = new Set(parentActive);
    nextActive.add(key);
    const execution = this.active.run(nextActive, () => this.execute(route, request, context));
    void execution.then(
      (outcome) => {
        this.finishPending(key, entry, outcome);
      },
      (error: unknown) => {
        route.reportError(error);
        this.finishPending(key, entry, {
          status: 'rejected',
          syncId: null,
          error: toInternalErrorEnvelope(),
        });
      },
    );
    return promise;
  }

  private finishPending(key: string, entry: PendingEntry, outcome: CanonicalOutcome): void {
    if (this.pending.get(key) === entry) this.pending.delete(key);
    entry.session.pending = Math.max(0, entry.session.pending - 1);
    if (
      !this.closed &&
      !entry.session.retired &&
      (!entry.receiptBacked || outcome.status === 'accepted' || !outcome.error?.retryable)
    ) {
      this.rememberCompleted(entry.session, entry.transactionId, {
        fingerprint: entry.fingerprint,
        response: outcome,
      });
    }
    entry.cancelTimer();
    entry.settle(outcome);
  }

  private lookupRemembered<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    session: SessionState,
    key: string,
    transactionId: number,
    fingerprint: string,
  ): SyncTransactionEnvelope | null {
    const completed = this.lookupCompleted(route, request, session, key, fingerprint);
    if (completed) return completed;
    const expiredFingerprint = session.expired.get(transactionId);
    if (expiredFingerprint !== undefined) {
      return this.reject(
        route,
        request,
        expiredFingerprint === fingerprint ? EXPIRED_ERROR : CONFLICT_ERROR,
      );
    }
    return null;
  }

  private rememberCompleted(
    session: SessionState,
    transactionId: number,
    entry: CompletedEntry,
  ): void {
    const key = identityKey(session.clientId, transactionId);
    session.completed.delete(transactionId);
    session.completed.set(transactionId, entry);
    this.completedOrder.delete(key);
    this.completedOrder.set(key, {
      session,
      transactionId,
      fingerprint: entry.fingerprint,
    });
    this.evictCompletedBudget();
    this.enforceExpiredBudget();
  }

  private evictCompletedBudget(): void {
    while (this.completedOrder.size > this.maxCompletedEntries) {
      const oldest = this.completedOrder.entries().next().value;
      if (oldest === undefined) return;
      const [key, ordered] = oldest;
      this.completedOrder.delete(key);
      ordered.session.completed.delete(ordered.transactionId);
      this.addExpired(ordered.session, ordered.transactionId, ordered.fingerprint);
    }
  }

  private addExpired(session: SessionState, transactionId: number, fingerprint: string): void {
    if (session.retired || transactionId <= session.floor) return;
    const key = identityKey(session.clientId, transactionId);
    session.expired.delete(transactionId);
    session.expired.set(transactionId, fingerprint);
    this.expiredOrder.delete(key);
    this.expiredOrder.set(key, { session, transactionId, fingerprint });
  }

  private enforceExpiredBudget(): void {
    while (this.expiredOrder.size > this.maxExpiredEntries) {
      this.pruneExpiredByFloor();
      if (this.expiredOrder.size <= this.maxExpiredEntries) return;
      const oldest = this.expiredOrder.entries().next().value;
      if (oldest === undefined) return;
      const [key, ordered] = oldest;
      this.expiredOrder.delete(key);
      ordered.session.expired.delete(ordered.transactionId);
      if (ordered.transactionId > ordered.session.floor) {
        ordered.session.floor = ordered.transactionId;
        this.pruneSessionExpired(ordered.session);
      }
    }
  }

  private pruneExpiredByFloor(): void {
    for (const [key, ordered] of this.expiredOrder) {
      if (ordered.session.retired || ordered.transactionId <= ordered.session.floor) {
        this.expiredOrder.delete(key);
        ordered.session.expired.delete(ordered.transactionId);
      }
    }
  }

  private pruneSessionExpired(session: SessionState): void {
    for (const transactionId of session.expired.keys()) {
      if (transactionId <= session.floor || session.retired) {
        session.expired.delete(transactionId);
        this.expiredOrder.delete(identityKey(session.clientId, transactionId));
      }
    }
  }

  private async execute<TArgs, TIntent>(
    route: RouteState<TArgs, TIntent>,
    request: SyncTransactionRequest<TArgs, TIntent>,
    context: SyncTransactionCommitContext,
  ): Promise<CanonicalOutcome> {
    try {
      const result = await route.options.commit(request, context);
      if (result.status === 'accepted') {
        if (!Number.isSafeInteger(result.syncId) || result.syncId < 0) {
          route.reportError(new Error('Transaction commit returned an invalid syncId'));
          return { status: 'rejected', syncId: null, error: toInternalErrorEnvelope() };
        }
        return { status: 'accepted', syncId: result.syncId, error: null };
      }
      return { status: 'rejected', syncId: null, error: envelopeFrom(result.error) };
    } catch (error) {
      if (error instanceof SyncDomainError) {
        return { status: 'rejected', syncId: null, error: toSyncErrorEnvelope(error) };
      }
      route.reportError(error);
      return { status: 'rejected', syncId: null, error: toInternalErrorEnvelope() };
    }
  }
}

export function createSyncTransactionCoordinator(
  options: SyncTransactionCoordinatorOptions = {},
): SyncTransactionCoordinator {
  return new TransactionCoordinator(options);
}

/**
 * Standalone route handler backed by its own coordinator. Daemon runtime routes share one
 * coordinator via `createSyncTransactionCoordinator`, so identities cannot overlap across routes.
 */
export function createSyncTransactionHandler<TArgs = unknown, TIntent = unknown>(
  options: SyncTransactionHandlerOptions<TArgs, TIntent>,
): SyncTransactionHandler<TArgs, TIntent> {
  const coordinator = createSyncTransactionCoordinator({
    ...(options.maxPendingEntries !== undefined
      ? { maxPendingEntries: options.maxPendingEntries }
      : {}),
    ...(options.maxWaitersPerTransaction !== undefined
      ? { maxWaitersPerTransaction: options.maxWaitersPerTransaction }
      : {}),
    ...(options.maxCompletedEntries !== undefined
      ? { maxCompletedEntries: options.maxCompletedEntries }
      : {}),
    ...(options.maxExpiredEntries !== undefined
      ? { maxExpiredEntries: options.maxExpiredEntries }
      : {}),
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    ...(options.maxRetiredSessions !== undefined
      ? { maxRetiredSessions: options.maxRetiredSessions }
      : {}),
    ...(options.commitTimeoutMs !== undefined ? { commitTimeoutMs: options.commitTimeoutMs } : {}),
  });
  const handler = coordinator.createHandler({
    transaction: options.transaction,
    authorize: options.authorize,
    commit: options.commit,
    ...(options.resolveReceipt ? { resolveReceipt: options.resolveReceipt } : {}),
    ...(options.isSessionRetired ? { isSessionRetired: options.isSessionRetired } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });
  return {
    handle: (request) => handler.handle(request),
    close: () => coordinator.close(),
  };
}
