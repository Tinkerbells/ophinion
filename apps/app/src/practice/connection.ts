// New file (not derived from Paseo): app-local session-scoped practice connection over the
// client sync layer. Opens nothing until connect(); credentials stay in memory only.

import {
  createLearningClient,
  openLearningStores,
  type LearningClient,
  type LearningSyncStores,
} from '@ophinion/client/learning';
import {
  partitionKeyOf,
  SyncRpcError,
  SyncedStoreRegistry,
  type SyncTransactionResult,
} from '@ophinion/client/sync';
import { WebSocketSyncHost, type WebSocketSyncHostStatus } from '@ophinion/client/transport';
import type {
  AttemptInput,
  ConceptInput,
  LearningConceptView,
  LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import { learningGraph, learningPlan } from '@ophinion/protocol/learning/descriptor';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import { actionBound, makeObservable, observableRef, runInAction } from 'mobx';
import type { SharedHostSource } from '../learning/connection-source';

export type PracticeConnectionStatus =
  'disconnected' | 'connecting' | 'ready' | 'reconnecting' | 'error';

export type PracticeWriteErrorKind = 'refused' | 'uncertain';

/**
 * Rejection from createConcept/recordAttempt. `refused` means the daemon definitively rejected
 * the write before recording it; `uncertain` means the connection closed or the outcome was
 * unknown, so the daemon may have recorded it and a second submission could duplicate work.
 */
export interface PracticeWriteErrorOptions extends ErrorOptions {
  readonly domainCode?: string;
}

export class PracticeWriteError extends Error {
  readonly kind: PracticeWriteErrorKind;
  readonly domainCode: string | undefined;

  constructor(message: string, kind: PracticeWriteErrorKind, options?: PracticeWriteErrorOptions) {
    super(message, options);
    this.name = 'PracticeWriteError';
    this.kind = kind;
    this.domainCode = options?.domainCode;
  }
}

/** True only when the daemon may have recorded the write and a resubmission could duplicate it. */
export function isUncertainWriteError(error: unknown): boolean {
  return error instanceof PracticeWriteError && error.kind === 'uncertain';
}

const EMPTY_GRAPH: readonly LearningConceptView[] = Object.freeze([]);
const EMPTY_PLAN: readonly LearningPlanItem[] = Object.freeze([]);

const AUTH_ERROR = 'Authentication failed. Check the access token.';
const UNSUPPORTED_ERROR = 'The daemon protocol is not compatible with this app.';
const UNREACHABLE_ERROR =
  "Could not reach the daemon at that endpoint. Check the address and that the daemon accepts this app's origin.";
const CLOSED_ERROR = 'The connection to the daemon closed. Reconnect to continue.';
const NOT_CONNECTED_ERROR = 'Not connected to the daemon.';
const LOADING_ERROR = 'Learning data is still loading. Try again when it is ready.';
const RECONNECTING_ERROR = 'The daemon connection is reconnecting. Try again when it is ready.';
const UNAVAILABLE_ERROR = 'The daemon connection is not available.';
const REFUSED_ERROR = 'The daemon refused the request. Check the values and try again.';
const UNKNOWN_OUTCOME_ERROR =
  'The daemon could not confirm the save. Refresh and check progress before trying again.';
const UNCERTAIN_WRITE_ERROR =
  'The connection closed before the daemon confirmed the save. Refresh and check your progress before trying again.';
const REFRESH_ERROR = 'Could not refresh learning data. Try again.';
const CLOSED_BEFORE_CONFIRMATION_ERROR = 'Connection closed before the operation completed.';
const DESKTOP_DAEMON_UNAVAILABLE_ERROR = 'The local daemon is not available.';
const DESKTOP_CONNECTION_UNAVAILABLE_ERROR = 'The desktop daemon connection is not available.';
export const PENDING_DISCONNECT_ERROR = 'Wait for the pending save to finish before disconnecting.';
export const PENDING_CONNECT_ERROR = 'Wait for the pending save to finish before reconnecting.';
const MAX_ERROR_LENGTH = 240;

interface ValidatedConnection {
  readonly endpoint: string;
  readonly token: string;
}

type ValidationResult =
  | { readonly ok: true; readonly value: ValidatedConnection }
  | { readonly ok: false; readonly message: string };

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  );
}

/** Accepts a loopback WebSocket endpoint or a secure endpoint, never embedded secrets or queries. */
function validateConnection(endpoint: string, token: string): ValidationResult {
  const trimmedEndpoint = endpoint.trim();
  if (trimmedEndpoint.length === 0) {
    return {
      ok: false,
      message: 'Enter a daemon WebSocket endpoint such as ws://127.0.0.1:4317.',
    };
  }
  let url: URL;
  try {
    url = new URL(trimmedEndpoint);
  } catch {
    return {
      ok: false,
      message: 'Enter a valid WebSocket endpoint such as ws://127.0.0.1:4317.',
    };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, message: 'Use a loopback ws:// endpoint or a secure wss:// endpoint.' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return {
      ok: false,
      message: 'Remove credentials from the endpoint. Enter the access token separately.',
    };
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return {
      ok: false,
      message: 'Remove query parameters and fragments from the endpoint.',
    };
  }
  if (url.hostname.length === 0) {
    return { ok: false, message: 'Enter an endpoint with a host.' };
  }
  if (url.protocol === 'ws:' && !isLoopbackHostname(url.hostname)) {
    return {
      ok: false,
      message: 'Use a loopback ws:// endpoint or a secure wss:// endpoint.',
    };
  }
  const trimmedToken = token.trim();
  if (trimmedToken.length === 0) {
    return { ok: false, message: 'Enter the daemon access token.' };
  }
  return { ok: true, value: { endpoint: url.toString(), token: trimmedToken } };
}

/**
 * One active daemon connection: host, store registry, learning projections and transaction
 * client. Disposal is one-way and late callbacks from a retired session are ignored.
 */
interface ConnectionSession {
  readonly host: WebSocketSyncHost;
  readonly ownedHost: boolean;
  readonly shared: boolean;
  readonly registry: SyncedStoreRegistry;
  readonly stores: LearningSyncStores;
  readonly client: LearningClient;
  readonly token: string;
  readonly unsubscribes: Array<() => void>;
  storesStarted: boolean;
  hostConnected: boolean;
  hostStatus: WebSocketSyncHostStatus;
  everReady: boolean;
  fatalError: string | null;
  disposed: boolean;
  pendingWrites: number;
}

export interface PracticeConnectionOptions {
  /** Borrowed shell-owned host source for desktop builds; omitted for explicit connections. */
  readonly sharedHost?: SharedHostSource;
}

function safeText(value: string | null | undefined, token: string, fallback: string): string {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0) return fallback;
  const scrubbed = token.length > 0 ? trimmed.split(token).join('[redacted]') : trimmed;
  return scrubbed.length > MAX_ERROR_LENGTH
    ? `${scrubbed.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : scrubbed;
}

function envelopeMessage(envelope: SyncErrorEnvelope, token: string, fallback: string): string {
  if (envelope.code === 'unauthorized') return AUTH_ERROR;
  if (envelope.code === 'unsupported') return UNSUPPORTED_ERROR;
  if (envelope.code === 'unavailable') {
    if (envelope.message === 'Disconnected') return NOT_CONNECTED_ERROR;
    if (envelope.message === 'Transaction client disposed') return CLOSED_BEFORE_CONFIRMATION_ERROR;
    if (envelope.message.includes('not connected')) return NOT_CONNECTED_ERROR;
    if (envelope.message.includes('closed before catch-up completed')) {
      return 'The connection was interrupted. Try again.';
    }
    if (envelope.message.includes('is closed')) return CLOSED_BEFORE_CONFIRMATION_ERROR;
  }
  return safeText(envelope.message, token, fallback);
}

function refreshErrorText(error: unknown, token: string): string {
  if (error instanceof SyncRpcError) return envelopeMessage(error.envelope, token, REFRESH_ERROR);
  if (error instanceof Error) return safeText(error.message, token, REFRESH_ERROR);
  return REFRESH_ERROR;
}

function writeResultErrorText(result: SyncTransactionResult, token: string): string {
  return result.error === null
    ? REFUSED_ERROR
    : envelopeMessage(result.error, token, REFUSED_ERROR);
}

function storeFailureText(error: SyncErrorEnvelope | null, token: string): string {
  return error === null ? REFRESH_ERROR : envelopeMessage(error, token, REFRESH_ERROR);
}

/**
 * Explicit session-only practice connection. MobX observables hold the connection state and the
 * confirmed graph/plan projections; arrays are replaced by reference on authoritative updates.
 */
export class PracticeConnection {
  status: PracticeConnectionStatus = 'disconnected';
  error: string | null = null;
  graph: readonly LearningConceptView[] = EMPTY_GRAPH;
  plan: readonly LearningPlanItem[] = EMPTY_PLAN;
  private session: ConnectionSession | null = null;
  private readonly sharedSource: SharedHostSource | null;
  private sharedActive = false;
  private unsubscribeShared: (() => void) | null = null;

  constructor(options: PracticeConnectionOptions = {}) {
    this.sharedSource = options.sharedHost ?? null;
    if (this.isDesktop) this.status = 'connecting';
    makeObservable(this, {
      status: observableRef,
      error: observableRef,
      graph: observableRef,
      plan: observableRef,
      connect: actionBound,
      disconnect: actionBound,
      startShared: actionBound,
      dispose: actionBound,
    });
  }

  /** True when this session borrows the shell-owned desktop bridge host. */
  get isDesktop(): boolean {
    return this.sharedSource?.isDesktop === true;
  }

  /** Replaces any active session; an invalid endpoint or blank token never opens a socket. */
  connect(endpoint: string, token: string): void {
    if ((this.session?.pendingWrites ?? 0) > 0) {
      throw new Error(PENDING_CONNECT_ERROR);
    }
    this.stopShared();
    this.teardownSession();
    const validation = validateConnection(endpoint, token);
    if (!validation.ok) {
      this.resetObservables();
      this.updateObservables(() => {
        this.status = 'error';
        this.error = validation.message;
      });
      return;
    }
    const value = validation.value;
    this.updateObservables(() => {
      this.status = 'connecting';
      this.error = null;
      this.graph = EMPTY_GRAPH;
      this.plan = EMPTY_PLAN;
    });
    let session: ConnectionSession | null = null;
    const host = new WebSocketSyncHost({
      url: value.endpoint,
      token: value.token,
      onError: (error, context) => {
        if (session !== null) this.handleHostError(session, error, context);
      },
      onStatusChange: (hostStatus) => {
        if (session !== null) this.handleHostStatus(session, hostStatus);
      },
    });
    const registry = new SyncedStoreRegistry({ host, onError: () => undefined });
    const stores = openLearningStores(registry);
    const client = createLearningClient({
      host,
      clientId: 'practice',
      registry,
    });
    session = {
      host,
      ownedHost: true,
      shared: false,
      registry,
      stores,
      client,
      token: value.token,
      unsubscribes: [],
      storesStarted: false,
      hostConnected: false,
      hostStatus: host.status,
      everReady: false,
      fatalError: null,
      disposed: false,
      pendingWrites: 0,
    };
    this.session = session;
    if (host.status !== 'connecting') this.handleHostStatus(session, host.status);
  }

  /**
   * Tears down the active session and clears confirmed data. Refuses while a write is pending so
   * an unacknowledged attempt cannot be silently forgotten and later duplicated.
   */
  disconnect(): void {
    if ((this.session?.pendingWrites ?? 0) > 0) {
      throw new Error(PENDING_DISCONNECT_ERROR);
    }
    this.stopShared();
    this.teardownSession();
    this.resetObservables();
  }

  /**
   * Tears down the active session and clears confirmed data. Idempotent and safe before the
   * first connect, so a StrictMode effect cleanup and remount can reuse the instance.
   */
  dispose(): void {
    this.stopShared();
    this.teardownSession();
    this.resetObservables();
  }

  /**
   * Borrows the shell-owned desktop host without owning it. Idempotent and safe to call again
   * after disposal, so a StrictMode effect cleanup and remount reuses the same host.
   */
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

  /** Forces fresh authoritative reads of both graph and plan, even when the plan is unchanged. */
  refresh(): Promise<void> {
    return this.runRefresh();
  }

  /** Resolves only after daemon acceptance; rejects with a safe Error on refusal or disposal. */
  createConcept(concept: ConceptInput): Promise<void> {
    return this.runWrite((session) => session.client.upsertConcept(concept));
  }

  /** Creates or replaces a concept while keeping its identity; daemon acceptance only. */
  updateConcept(concept: ConceptInput): Promise<void> {
    return this.runWrite((session) => session.client.upsertConcept(concept));
  }

  /** Replaces a concept's prerequisite links; daemon acceptance only. */
  setPrerequisites(conceptId: string, prerequisites: string[]): Promise<void> {
    return this.runWrite((session) => session.client.setPrerequisites(conceptId, prerequisites));
  }

  /** Removes a concept once the daemon accepts it; daemon acceptance only. */
  removeConcept(conceptId: string): Promise<void> {
    return this.runWrite((session) => session.client.removeConcept(conceptId));
  }

  /** Resolves only after daemon acceptance; rejects with a safe Error on refusal or disposal. */
  recordAttempt(attempt: AttemptInput): Promise<void> {
    return this.runWrite((session) => session.client.recordAttempt(attempt));
  }

  private stopShared(): void {
    this.sharedActive = false;
    const unsubscribe = this.unsubscribeShared;
    this.unsubscribeShared = null;
    if (unsubscribe === null) return;
    try {
      unsubscribe();
    } catch {
      // The shell source is already detached when its cleanup throws.
    }
  }

  private applySharedSource(): void {
    if (!this.sharedActive) return;
    const source = this.sharedSource;
    if (source === null || !source.isDesktop) return;
    const host = source.host;
    const current = this.session;
    if (current !== null && !(current.shared && current.host === host)) {
      this.teardownSession(current);
    }
    if (host === null) {
      this.applySharedWithoutHost(source);
      return;
    }
    const existing = this.session;
    if (existing !== null && existing.shared && existing.host === host) {
      this.refreshSharedStatus(existing);
      return;
    }
    this.attachSharedSession(host);
  }

  private applySharedWithoutHost(source: SharedHostSource): void {
    const status = source.status;
    let nextError: string | null = null;
    let nextStatus: PracticeConnectionStatus = 'connecting';
    // Before the shell boot publishes its first status the bridge exists but has not subscribed
    // yet; that is still a starting connection, not an unavailable one.
    const starting = !status.bridgeAvailable || status.daemon.state === 'starting';
    const daemonUnavailable =
      status.daemon.state === 'stopped' || status.daemon.state === 'errored';
    const transportUnavailable =
      status.transport === 'closed' || status.transport === 'unavailable';
    if (!starting) {
      if (daemonUnavailable || transportUnavailable) {
        nextError = status.reason ?? DESKTOP_DAEMON_UNAVAILABLE_ERROR;
        nextStatus = 'error';
      } else if (status.transport === 'reconnecting') {
        nextError = status.reason ?? UNREACHABLE_ERROR;
        nextStatus = 'error';
      }
    }
    this.updateObservables(() => {
      if (!this.sharedActive) return;
      this.graph = EMPTY_GRAPH;
      this.plan = EMPTY_PLAN;
      this.status = nextStatus;
      this.error = nextError;
    });
  }

  private attachSharedSession(host: WebSocketSyncHost): void {
    let session: ConnectionSession | null = null;
    const unsubscribeHost = host.addStatusListener((status) => {
      if (session !== null) this.handleHostStatus(session, status);
    });
    const registry = new SyncedStoreRegistry({ host, onError: () => undefined });
    const stores = openLearningStores(registry);
    const client = createLearningClient({
      host,
      clientId: 'practice',
      registry,
    });
    session = {
      host,
      ownedHost: false,
      shared: true,
      registry,
      stores,
      client,
      token: '',
      unsubscribes: [unsubscribeHost],
      storesStarted: false,
      hostConnected: false,
      hostStatus: host.status,
      everReady: false,
      fatalError: null,
      disposed: false,
      pendingWrites: 0,
    };
    this.session = session;
    this.handleHostStatus(session, host.status);
    if (this.session === session && !session.disposed) this.refreshSharedStatus(session);
  }

  private effectiveSharedTransport(
    session: ConnectionSession,
    source: SharedHostSource,
  ): WebSocketSyncHostStatus | 'unavailable' {
    const transport = source.status.transport;
    if (transport === 'unavailable') return 'unavailable';
    if (session.hostStatus === 'closed') return 'closed';
    if (session.hostStatus === 'reconnecting') return 'reconnecting';
    return transport;
  }

  private sharedCanSetStatus(session: ConnectionSession): boolean {
    const source = this.sharedSource;
    if (source === null || !source.isDesktop) return false;
    if (source.status.daemon.state !== 'running') return false;
    const transport = this.effectiveSharedTransport(session, source);
    return session.hostStatus === 'connected' && transport === 'connected';
  }

  private refreshSharedStatus(session: ConnectionSession): void {
    if (this.session !== session || session.disposed || !session.shared) return;
    const source = this.sharedSource;
    if (source === null || !source.isDesktop) return;
    const status = source.status;
    if (!status.bridgeAvailable || status.daemon.state === 'starting') {
      this.setSharedIdle(session);
      return;
    }
    if (status.daemon.state === 'stopped' || status.daemon.state === 'errored') {
      this.setSharedStatus(session, 'error', status.reason ?? DESKTOP_DAEMON_UNAVAILABLE_ERROR);
      return;
    }
    const transport = this.effectiveSharedTransport(session, source);
    if (transport === 'connected' && session.hostStatus === 'connected') {
      this.applyStoreState(session);
      return;
    }
    if (transport === 'connected' || transport === 'connecting') {
      this.setSharedIdle(session);
      return;
    }
    if (transport === 'reconnecting' && session.everReady) {
      this.setSharedStatus(session, 'reconnecting', null);
      return;
    }
    const fallback =
      transport === 'reconnecting' ? UNREACHABLE_ERROR : DESKTOP_CONNECTION_UNAVAILABLE_ERROR;
    this.setSharedStatus(session, 'error', status.reason ?? fallback);
  }

  private setSharedIdle(session: ConnectionSession): void {
    this.setSharedStatus(session, session.everReady ? 'reconnecting' : 'connecting', null);
  }

  private setSharedStatus(
    session: ConnectionSession,
    status: PracticeConnectionStatus,
    error: string | null,
  ): void {
    this.updateObservables(() => {
      if (this.session !== session || session.disposed) return;
      if (this.status !== status) this.status = status;
      if (this.error !== error) this.error = error;
    });
  }

  private async runRefresh(): Promise<void> {
    const session = this.session;
    if (session === null || session.disposed) {
      throw new Error(NOT_CONNECTED_ERROR);
    }
    if (!session.hostConnected) {
      throw new Error(RECONNECTING_ERROR);
    }
    if (!session.storesStarted) {
      throw new Error(LOADING_ERROR);
    }
    if (session.stores.graph.getSnapshot().status === 'error') {
      session.stores.graph.retry();
    }
    if (session.stores.plan.getSnapshot().status === 'error') {
      session.stores.plan.retry();
    }
    try {
      await Promise.all([
        session.registry.reconcilePartition(partitionKeyOf(learningGraph, {})),
        session.registry.reconcilePartition(partitionKeyOf(learningPlan, {})),
      ]);
    } catch (error) {
      if (this.session === session && !session.disposed) this.applyStoreState(session);
      throw new Error(refreshErrorText(error, session.token), { cause: error });
    }
    if (this.session !== session || session.disposed) {
      throw new Error(CLOSED_BEFORE_CONFIRMATION_ERROR);
    }
    this.applyStoreState(session);
  }

  private async runWrite(
    submit: (session: ConnectionSession) => Promise<SyncTransactionResult>,
  ): Promise<void> {
    const session = this.requireWritableSession();
    session.pendingWrites += 1;
    try {
      let result: SyncTransactionResult;
      try {
        result = await submit(session);
      } catch (error) {
        const message =
          error instanceof Error
            ? safeText(error.message, session.token, REFUSED_ERROR)
            : REFUSED_ERROR;
        throw new PracticeWriteError(message, 'uncertain', { cause: error });
      }
      if (result.status === 'accepted') return;
      throw this.createWriteError(session, result);
    } finally {
      session.pendingWrites -= 1;
    }
  }

  private createWriteError(
    session: ConnectionSession,
    result: SyncTransactionResult,
  ): PracticeWriteError {
    if (result.status === 'unknown') {
      return new PracticeWriteError(UNKNOWN_OUTCOME_ERROR, 'uncertain');
    }
    const envelope = result.error;
    if (envelope === null) {
      return new PracticeWriteError(REFUSED_ERROR, 'refused');
    }
    if (envelope.code === 'unavailable' && envelope.message === 'Transaction client disposed') {
      return new PracticeWriteError(UNCERTAIN_WRITE_ERROR, 'uncertain');
    }
    return new PracticeWriteError(writeResultErrorText(result, session.token), 'refused', {
      ...(envelope.domainCode !== undefined ? { domainCode: envelope.domainCode } : {}),
    });
  }

  private requireWritableSession(): ConnectionSession {
    const session = this.session;
    if (session === null || session.disposed) {
      throw new PracticeWriteError(NOT_CONNECTED_ERROR, 'refused');
    }
    if (this.status === 'connecting') {
      throw new PracticeWriteError(LOADING_ERROR, 'refused');
    }
    if (this.status === 'reconnecting') {
      throw new PracticeWriteError(RECONNECTING_ERROR, 'refused');
    }
    if (this.status !== 'ready' || !session.hostConnected) {
      throw new PracticeWriteError(UNAVAILABLE_ERROR, 'refused');
    }
    return session;
  }

  private handleHostStatus(session: ConnectionSession, status: WebSocketSyncHostStatus): void {
    if (this.session !== session || session.disposed) return;
    session.hostStatus = status;
    if (status === 'connecting') {
      if (session.shared) this.refreshSharedStatus(session);
      return;
    }
    const connected = status === 'connected';
    if (connected) {
      session.hostConnected = true;
      session.registry.connected();
      session.client.connected();
    } else {
      session.hostConnected = false;
      session.registry.disconnected();
      session.client.disconnected();
    }
    if (this.session !== session || session.disposed) return;
    if (session.shared) {
      if (connected) this.startStores(session);
      this.refreshSharedStatus(session);
      return;
    }
    if (connected) {
      this.startStores(session);
      this.applyStoreState(session);
      return;
    }
    if (status === 'closed') {
      this.updateObservables(() => {
        this.status = 'error';
        this.error = session.fatalError ?? CLOSED_ERROR;
      });
      return;
    }
    if (session.everReady) {
      this.updateObservables(() => {
        this.status = 'reconnecting';
        this.error = null;
      });
    } else if (session.fatalError === null) {
      this.updateObservables(() => {
        this.status = 'error';
        this.error = UNREACHABLE_ERROR;
      });
    }
  }

  private handleHostError(session: ConnectionSession, error: unknown, context: string): void {
    if (this.session !== session || session.disposed) return;
    if (!(error instanceof SyncRpcError)) return;
    const { envelope } = error;
    const fatal =
      envelope.code === 'unauthorized' ||
      envelope.code === 'unsupported' ||
      (context === 'handshake' && !envelope.retryable);
    if (!fatal) return;
    const message = envelopeMessage(envelope, session.token, REFUSED_ERROR);
    session.fatalError = message;
    this.updateObservables(() => {
      this.status = 'error';
      this.error = message;
      this.graph = EMPTY_GRAPH;
      this.plan = EMPTY_PLAN;
    });
    // The host cannot recover from a fatal handshake refusal: settle pending writes and release it.
    this.teardownSession(session);
  }

  private startStores(session: ConnectionSession): void {
    if (session.storesStarted) return;
    session.storesStarted = true;
    const update = (): void => {
      if (this.session === session && !session.disposed) this.applyStoreState(session);
    };
    try {
      session.unsubscribes.push(
        session.stores.graph.subscribe(update),
        session.stores.plan.subscribe(update),
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? safeText(error.message, session.token, REFRESH_ERROR)
          : REFRESH_ERROR;
      session.fatalError = message;
      this.updateObservables(() => {
        this.status = 'error';
        this.error = message;
      });
    }
  }

  private applyStoreState(session: ConnectionSession): void {
    if (this.session !== session || session.disposed) return;
    const graphSnapshot = session.stores.graph.getSnapshot();
    const planSnapshot = session.stores.plan.getSnapshot();
    const graph = graphSnapshot.data?.items ?? (session.everReady ? this.graph : EMPTY_GRAPH);
    const plan = planSnapshot.data?.items ?? (session.everReady ? this.plan : EMPTY_PLAN);
    const graphFailure =
      graphSnapshot.status === 'error'
        ? storeFailureText(graphSnapshot.error, session.token)
        : null;
    const planFailure =
      planSnapshot.status === 'error' ? storeFailureText(planSnapshot.error, session.token) : null;
    const failure = graphFailure ?? planFailure;
    const fatalEnvelope = [
      graphSnapshot.status === 'error' ? graphSnapshot.error : null,
      planSnapshot.status === 'error' ? planSnapshot.error : null,
    ].find(
      (envelope) =>
        envelope !== null && (envelope.code === 'unauthorized' || envelope.code === 'unsupported'),
    );
    const ready =
      graphSnapshot.status === 'ready' &&
      graphSnapshot.data !== null &&
      planSnapshot.status === 'ready' &&
      planSnapshot.data !== null;
    if (ready) session.everReady = true;
    this.updateObservables(() => {
      if (this.graph !== graph) this.graph = graph;
      if (this.plan !== plan) this.plan = plan;
      if (!session.hostConnected || session.disposed || this.session !== session) return;
      if (session.shared && !this.sharedCanSetStatus(session)) return;
      if (failure !== null) {
        if (fatalEnvelope !== undefined && fatalEnvelope !== null) {
          this.status = 'error';
          this.error = envelopeMessage(fatalEnvelope, session.token, REFUSED_ERROR);
          return;
        }
        if (session.everReady) {
          // Projection reads failed after confirmed progress: keep the connection ready so the
          // model shows a retryable read error instead of a connection failure. refresh() retries
          // the failed partitions.
          this.status = 'ready';
          this.error = null;
          return;
        }
        this.status = 'error';
        this.error = failure;
        return;
      }
      if (ready) {
        this.status = 'ready';
        this.error = null;
        return;
      }
      if (session.everReady && session.hostConnected && this.status === 'ready') {
        // A projection retry in progress keeps the confirmed connection ready without flicker.
        this.error = null;
        return;
      }
      this.status = session.everReady ? 'reconnecting' : 'connecting';
      this.error = null;
    });
  }

  private updateObservables(update: () => void): void {
    runInAction(update);
  }

  private resetObservables(): void {
    this.updateObservables(() => {
      this.status = 'disconnected';
      this.error = null;
      this.graph = EMPTY_GRAPH;
      this.plan = EMPTY_PLAN;
    });
  }

  private teardownSession(expected: ConnectionSession | null = this.session): void {
    const session = expected;
    if (session === null) return;
    if (this.session === session) this.session = null;
    session.disposed = true;
    session.hostConnected = false;
    for (const unsubscribe of session.unsubscribes.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // A retired store listener must not block cleanup.
      }
    }
    try {
      session.client.dispose();
    } catch {
      // Pending writes already settle through the disposed transaction client.
    }
    try {
      session.registry.clear();
    } catch {
      // Teardown continues to close the transport.
    }
    if (session.ownedHost) {
      try {
        session.host.dispose();
      } catch {
        // The transport is already closed or closing.
      }
    }
  }
}
