import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { SyncDeliveryMessage } from '../sync/index.js';

/** Caller identity derived from the authenticated runtime connection, never from request args. */
export interface RuntimeConnectionIdentity {
  callerId?: string;
  admin: boolean;
}

/** Connection surface used by the routed dispatcher; no transport internals leak into routes. */
export interface RuntimeConnectionPort {
  readonly id: string;
  readonly authenticated: boolean;
  readonly clientId: string | undefined;
  readonly isOpen: boolean;
  send(message: SyncDeliveryMessage): void;
}

/** Per-socket state: identity, authentication state and the bound outbound writer. */
export class RuntimeConnection implements RuntimeConnectionPort {
  readonly id: string;
  readonly socket: WebSocket;
  authenticated = false;
  clientId: string | undefined;
  awaitingPong = false;
  closed = false;
  authQueue: Promise<void> = Promise.resolve();

  private closeRequested = false;
  private handshakeTimer: NodeJS.Timeout | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private readonly closeGraceMs: number;
  private readonly closedPromise: Promise<void>;
  private resolveClosed: (() => void) | undefined;

  constructor(socket: WebSocket, closeGraceMs = 1000) {
    if (!Number.isSafeInteger(closeGraceMs) || closeGraceMs < 1) {
      throw new RangeError('closeGraceMs must be a positive integer');
    }
    this.id = randomUUID();
    this.socket = socket;
    this.closeGraceMs = closeGraceMs;
    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  markAuthenticated(clientId: string): void {
    this.authenticated = true;
    this.clientId = clientId;
    this.clearHandshakeTimer();
  }

  setHandshakeTimer(timer: NodeJS.Timeout): void {
    this.clearHandshakeTimer();
    this.handshakeTimer = timer;
  }

  clearHandshakeTimer(): void {
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
  }

  /** Sends one JSON control/data frame; drops it when the connection is no longer usable. */
  send(message: SyncDeliveryMessage): void {
    if (!this.isOpen) return;
    let text: string;
    try {
      text = JSON.stringify(message);
    } catch {
      return;
    }
    try {
      this.socket.send(text);
    } catch {
      // The socket may have closed between the state check and send; close cleanup handles it.
    }
  }

  /** Requests a graceful WebSocket close; sends nothing after this call. */
  close(code = 1000, reason = ''): void {
    if (this.closeRequested || this.closed) return;
    this.closeRequested = true;
    try {
      this.socket.close(code, reason);
    } catch {
      this.terminate();
      return;
    }
    if (this.closeTimer === undefined) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = undefined;
        if (!this.closed) this.terminate();
      }, this.closeGraceMs);
      this.closeTimer.unref?.();
    }
  }

  terminate(): void {
    try {
      this.socket.terminate();
    } catch {
      // Already closed.
    }
  }

  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearHandshakeTimer();
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    this.resolveClosed?.();
    this.resolveClosed = undefined;
  }

  whenClosed(): Promise<void> {
    return this.closedPromise;
  }
}
