// New file (not derived from Paseo): app desktop bootstrap over the preload bridge.

import {
  DESKTOP_BRIDGE_COMMANDS,
  WebSocketSyncHost,
  createDesktopBridgeConnection,
  isDesktopStatus,
  isOphinionDesktopApi,
  type DesktopBridgeConnection,
  type DesktopStatus,
  type OphinionDesktopApi,
  type WebSocketSyncHostStatus,
} from '@ophinion/client/transport';
import type { SharedHostSource } from '../learning/connection-source';

export const DESKTOP_UNAVAILABLE_REASON = 'The desktop bridge is not available.';
export const DESKTOP_DAEMON_UNAVAILABLE_REASON = 'The local daemon could not be connected.';
export const DESKTOP_DAEMON_DISCONNECTED_REASON = 'The local daemon connection was closed.';

const MAX_REASON_LENGTH = 240;
const INITIAL_CONNECTION_RETRY_MS = 500;
const MAX_CONNECTION_RETRY_MS = 5_000;

export interface DesktopShellStatus {
  readonly bridgeAvailable: boolean;
  readonly daemon: DesktopStatus;
  readonly transport: WebSocketSyncHostStatus | 'unavailable';
  /** Safe, user-facing reason when the connection is unavailable. */
  readonly reason: string | null;
}

const UNAVAILABLE_DAEMON: DesktopStatus = Object.freeze({
  state: 'stopped',
  ownership: 'none',
  reason: DESKTOP_UNAVAILABLE_REASON,
});

export const DESKTOP_UNAVAILABLE_STATUS: DesktopShellStatus = Object.freeze({
  bridgeAvailable: false,
  daemon: UNAVAILABLE_DAEMON,
  transport: 'unavailable',
  reason: DESKTOP_UNAVAILABLE_REASON,
});

const DESKTOP_STARTING_STATUS: DesktopShellStatus = Object.freeze({
  bridgeAvailable: true,
  daemon: Object.freeze({ state: 'starting', ownership: 'none' }),
  transport: 'connecting',
  reason: null,
});

export type DesktopStatusListener = (status: DesktopShellStatus) => void;

/** Reads the preload namespace, returning `null` outside the desktop wrapper. */
export function readDesktopBridge(): OphinionDesktopApi | null {
  if (typeof window === 'undefined' || !('ophinionDesktop' in window)) return null;
  const candidate: unknown = window.ophinionDesktop;
  return isOphinionDesktopApi(candidate) ? candidate : null;
}

/** Keeps only a bounded first line and scrubs tokens, credential patterns and stack frames. */
export function sanitizeDesktopReason(
  value: unknown,
  secrets: readonly string[] = [],
): string | null {
  if (typeof value !== 'string') return null;
  const firstLine = value.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine.length === 0 || /^at\s/.test(firstLine)) return null;
  let text = firstLine;
  for (const secret of secrets) {
    if (secret.length > 0) text = text.split(secret).join('[redacted]');
  }
  text = text
    .replace(
      /\b(token|api[_-]?key|credential|secret|passwd|password|authorization)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?\S+/gi,
      '$1=[redacted]',
    )
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 3)}...` : text;
}

function unrefTimer(handle: unknown): void {
  if (typeof handle !== 'object' || handle === null || !('unref' in handle)) return;
  const unref = handle.unref;
  if (typeof unref === 'function') unref.call(handle);
}

function deriveReason(
  daemon: DesktopStatus,
  transport: WebSocketSyncHostStatus | 'unavailable',
): string | null {
  if (daemon.reason !== undefined && daemon.reason.length > 0) return daemon.reason;
  if (transport === 'unavailable') return DESKTOP_UNAVAILABLE_REASON;
  if (transport === 'reconnecting' || transport === 'closed') {
    return DESKTOP_DAEMON_DISCONNECTED_REASON;
  }
  if (daemon.state === 'errored') return DESKTOP_DAEMON_UNAVAILABLE_REASON;
  if (daemon.state === 'stopped') return DESKTOP_DAEMON_DISCONNECTED_REASON;
  return null;
}

/**
 * Owns the desktop bridge connection for the app shell: resolves connection details from the
 * preload namespace, runs the standard sync host over the bridge channel, tracks safe daemon
 * and transport status, and releases everything on disposal. With no bridge it stays on the
 * unavailable status and opens nothing.
 */
export class DesktopBootstrap implements SharedHostSource {
  private readonly api: OphinionDesktopApi | null;
  private readonly listeners = new Set<DesktopStatusListener>();
  private readonly connectionListeners = new Set<() => void>();
  private sharedHost: WebSocketSyncHost | null = null;
  #connection: DesktopBridgeConnection | null = null;
  private unsubscribeStatus: (() => void) | null = null;
  #token: string | null = null;
  private startPromise: Promise<void> | null = null;
  private currentStatus: DesktopShellStatus = DESKTOP_UNAVAILABLE_STATUS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = INITIAL_CONNECTION_RETRY_MS;
  private connecting = false;
  private disposed = false;
  private generation = 0;
  private statusVersion = 0;

  constructor(api: OphinionDesktopApi | null = readDesktopBridge()) {
    this.api = api;
  }

  get isDesktop(): boolean {
    return this.api !== null;
  }

  get host(): WebSocketSyncHost | null {
    return this.sharedHost;
  }

  get status(): DesktopShellStatus {
    return this.currentStatus;
  }

  /**
   * Registers a status listener even while disposed: React StrictMode re-runs child effects before
   * the parent effect that revives the bootstrap, and disposal already clears old listeners.
   */
  addStatusListener(listener: DesktopStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Registers a connection listener even while disposed, mirroring `addStatusListener`. */
  addConnectionListener(listener: () => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  /** Starts once per lifecycle; a call after disposal restarts one fresh bridge connection. */
  start(): Promise<void> {
    if (this.disposed) {
      this.disposed = false;
      this.startPromise = null;
      this.connecting = false;
      this.retryDelayMs = INITIAL_CONNECTION_RETRY_MS;
      this.generation += 1;
      this.currentStatus = DESKTOP_UNAVAILABLE_STATUS;
    }
    if (this.startPromise === null) this.startPromise = this.boot();
    return this.startPromise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.connecting = false;
    this.startPromise = null;
    this.clearRetryTimer();
    this.releaseStatusListener();
    const host = this.sharedHost;
    this.sharedHost = null;
    if (host !== null) {
      try {
        host.dispose();
      } catch {
        // Disposal is one-way; a failed close must not keep the bootstrap alive.
      }
    }
    const connection = this.#connection;
    this.#connection = null;
    if (connection !== null) {
      try {
        connection.dispose();
      } catch {
        // Best-effort session teardown; window teardown also releases bridge sessions.
      }
    }
    this.#token = null;
    this.listeners.clear();
    this.connectionListeners.clear();
    this.currentStatus = DESKTOP_UNAVAILABLE_STATUS;
  }

  private async boot(): Promise<void> {
    const generation = this.generation;
    const api = this.api;
    if (api === null) {
      this.setStatus(DESKTOP_UNAVAILABLE_STATUS);
      return;
    }
    this.setStatus(DESKTOP_STARTING_STATUS);
    const statusVersion = this.statusVersion;
    try {
      this.unsubscribeStatus = api.subscribe((event) => this.handleBridgeEvent(event));
    } catch {
      this.failBridge();
      return;
    }
    if (!this.isCurrent(generation)) {
      this.releaseStatusListener();
      return;
    }

    try {
      const initialStatus = await api.invoke(DESKTOP_BRIDGE_COMMANDS.statusGet);
      // A bridge status event received while statusGet was in flight is newer than the snapshot.
      if (
        this.isCurrent(generation) &&
        this.statusVersion === statusVersion &&
        isDesktopStatus(initialStatus)
      ) {
        this.applyDaemonStatus(initialStatus);
      }
    } catch {
      // The daemon may still be starting; connection setup and status events report failures.
    }
    if (!this.isCurrent(generation)) return;
    await this.connectBridge(api);
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  private async connectBridge(api: OphinionDesktopApi): Promise<void> {
    if (this.disposed || this.connecting || this.#connection !== null) return;
    const generation = this.generation;
    this.clearRetryTimer();
    this.connecting = true;
    try {
      let connection: DesktopBridgeConnection;
      try {
        connection = await createDesktopBridgeConnection(api);
      } catch {
        if (this.isCurrent(generation)) this.failConnection();
        return;
      }
      if (!this.isCurrent(generation)) {
        connection.dispose();
        return;
      }
      this.#connection = connection;
      this.#token = connection.token;
      let host: WebSocketSyncHost | null = null;
      try {
        host = new WebSocketSyncHost({
          desktopBridge: connection.channel,
          token: connection.token,
          clientId: 'ophinion-app',
          onStatusChange: (status) => {
            if (host === null || this.sharedHost !== host || !this.isCurrent(generation)) return;
            this.updateTransport(status);
          },
          onError: () => {
            // The host maps failures to transport status; never surface raw errors in shell copy.
          },
        });
        this.sharedHost = host;
        this.retryDelayMs = INITIAL_CONNECTION_RETRY_MS;
        const daemon =
          this.currentStatus.daemon.state === 'errored' &&
          this.currentStatus.daemon.reason === DESKTOP_DAEMON_UNAVAILABLE_REASON
            ? { state: 'starting' as const, ownership: this.currentStatus.daemon.ownership }
            : this.currentStatus.daemon;
        this.setStatus({
          bridgeAvailable: true,
          daemon,
          transport: host.status,
          reason: deriveReason(daemon, host.status),
        });
        this.notifyConnectionListeners();
      } catch {
        this.sharedHost = null;
        this.#connection = null;
        this.#token = null;
        connection.dispose();
        if (this.isCurrent(generation)) this.failConnection();
      }
    } finally {
      if (generation === this.generation) this.connecting = false;
    }
  }

  private handleBridgeEvent(event: unknown): void {
    if (this.disposed || typeof event !== 'object' || event === null) return;
    if (!('kind' in event) || event.kind !== 'status') return;
    if (!('status' in event)) return;
    const status = event.status;
    if (!isDesktopStatus(status)) return;
    this.statusVersion += 1;
    this.applyDaemonStatus(status);
    if (status.state === 'running' && this.#connection === null) {
      const api = this.api;
      if (api !== null) void this.connectBridge(api);
    }
  }

  private applyDaemonStatus(status: DesktopStatus): void {
    const secrets = this.#token === null ? [] : [this.#token];
    let reason = status.reason === undefined ? null : sanitizeDesktopReason(status.reason, secrets);
    if (reason === null && typeof status.reason === 'string' && status.reason.trim().length > 0) {
      if (status.state === 'errored') reason = DESKTOP_DAEMON_UNAVAILABLE_REASON;
      else if (status.state === 'stopped') reason = DESKTOP_DAEMON_DISCONNECTED_REASON;
    }
    const daemon: DesktopStatus = {
      state: status.state,
      ownership: status.ownership,
      ...(reason !== null ? { reason } : {}),
    };
    const transport = this.currentStatus.transport;
    this.setStatus({
      bridgeAvailable: true,
      daemon,
      transport,
      reason: deriveReason(daemon, transport),
    });
  }

  private updateTransport(transport: WebSocketSyncHostStatus): void {
    const daemon = this.currentStatus.daemon;
    this.setStatus({
      bridgeAvailable: true,
      daemon,
      transport,
      reason: deriveReason(daemon, transport),
    });
  }

  private failBridge(): void {
    this.releaseStatusListener();
    this.applyConnectionFailure();
  }

  private failConnection(): void {
    this.applyConnectionFailure();
    this.scheduleConnectionRetry();
  }

  private applyConnectionFailure(): void {
    const ownership = this.currentStatus.daemon.ownership;
    const daemon: DesktopStatus = {
      state: 'errored',
      ownership,
      reason: DESKTOP_DAEMON_UNAVAILABLE_REASON,
    };
    this.setStatus({
      bridgeAvailable: true,
      daemon,
      transport: 'closed',
      reason: DESKTOP_DAEMON_UNAVAILABLE_REASON,
    });
  }

  private scheduleConnectionRetry(): void {
    if (this.disposed || this.api === null || this.retryTimer !== null) return;
    const handle = setTimeout(() => {
      this.retryTimer = null;
      const api = this.api;
      if (api !== null) void this.connectBridge(api);
    }, this.retryDelayMs);
    unrefTimer(handle);
    this.retryTimer = handle;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_CONNECTION_RETRY_MS);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setStatus(next: DesktopShellStatus): void {
    if (this.disposed) return;
    const current = this.currentStatus;
    if (
      current.bridgeAvailable === next.bridgeAvailable &&
      current.daemon.state === next.daemon.state &&
      current.daemon.ownership === next.daemon.ownership &&
      current.daemon.reason === next.daemon.reason &&
      current.transport === next.transport &&
      current.reason === next.reason
    ) {
      return;
    }
    this.currentStatus = next;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next);
      } catch {
        // A broken status observer must not break the connection bootstrap.
      }
    }
    this.notifyConnectionListeners();
  }

  private notifyConnectionListeners(): void {
    if (this.disposed) return;
    for (const listener of Array.from(this.connectionListeners)) {
      try {
        listener();
      } catch {
        // A broken connection observer must not break the connection bootstrap.
      }
    }
  }

  private releaseStatusListener(): void {
    const unsubscribe = this.unsubscribeStatus;
    this.unsubscribeStatus = null;
    if (unsubscribe === null) return;
    try {
      unsubscribe();
    } catch {
      // The preload subscription is already detached when its cleanup throws.
    }
  }
}
