// New file (not derived from Paseo): renderer-side adapter over the desktop preload bridge.

import type { WebSocketChannel, WebSocketLike } from './web-socket-host.js';

export interface DesktopEndpoint {
  readonly kind: 'unix' | 'pipe';
  readonly path: string;
}

export type DesktopDaemonState = 'starting' | 'running' | 'stopped' | 'errored';

export type DesktopDaemonOwnership = 'owned' | 'attached' | 'none';

export interface DesktopStatus {
  readonly state: DesktopDaemonState;
  readonly ownership: DesktopDaemonOwnership;
  readonly reason?: string;
}

export interface DesktopConnectionDetails {
  readonly endpoint: DesktopEndpoint;
  readonly token: string;
}

export type DesktopTransportEvent =
  | { readonly type: 'open' }
  | { readonly type: 'message'; readonly data: string }
  | { readonly type: 'close'; readonly code?: number; readonly reason?: string }
  | { readonly type: 'error'; readonly message: string };

export type DesktopBridgeEvent =
  | { readonly kind: 'status'; readonly status: DesktopStatus }
  | {
      readonly kind: 'transport';
      readonly sessionId: string;
      readonly event: DesktopTransportEvent;
    };

/** Narrow preload namespace exposed as `window.ophinionDesktop`. */
export interface OphinionDesktopApi {
  invoke(command: string, payload?: unknown): Promise<unknown>;
  subscribe(listener: (event: DesktopBridgeEvent) => void): () => void;
}

export const DESKTOP_BRIDGE_COMMANDS = {
  statusGet: 'desktop.status.get',
  connectionGet: 'desktop.connection.get',
  transportOpen: 'desktop.transport.open',
  transportSend: 'desktop.transport.send',
  transportClose: 'desktop.transport.close',
} as const;

/** Transport channel passed to `WebSocketSyncHost`'s explicit `desktopBridge` option. */
export interface DesktopBridgeChannel extends WebSocketChannel {
  connect(): WebSocketLike;
  /** Closes every session opened through this channel and rejects further connects. */
  dispose(): void;
}

export interface DesktopBridgeConnection {
  readonly endpoint: DesktopEndpoint;
  readonly token: string;
  readonly channel: DesktopBridgeChannel;
  /** Closes every active bridge session and releases their event subscriptions. */
  dispose(): void;
}

const OPEN_FAILED_MESSAGE = 'Desktop bridge transport session could not be opened.';
const SEND_FAILED_MESSAGE = 'Desktop bridge transport could not send the frame.';
const NOT_OPEN_MESSAGE = 'Desktop bridge transport is not open.';
const DISPOSED_MESSAGE = 'Desktop bridge connection is disposed.';
const DETAILS_FAILED_MESSAGE = 'Desktop connection details are unavailable.';
const DEFAULT_ERROR_MESSAGE = 'Desktop bridge transport error.';
const MAX_BUFFERED_EVENTS = 256;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDesktopDaemonState(value: unknown): value is DesktopDaemonState {
  return value === 'starting' || value === 'running' || value === 'stopped' || value === 'errored';
}

function isDesktopDaemonOwnership(value: unknown): value is DesktopDaemonOwnership {
  return value === 'owned' || value === 'attached' || value === 'none';
}

/** Validates a status payload received from the desktop host before reporting it to the UI. */
export function isDesktopStatus(value: unknown): value is DesktopStatus {
  if (!isPlainRecord(value)) return false;
  if (!isDesktopDaemonState(value.state) || !isDesktopDaemonOwnership(value.ownership)) {
    return false;
  }
  return value.reason === undefined || typeof value.reason === 'string';
}

/** True when a value has the preload bridge shape (`invoke` and `subscribe`). */
export function isOphinionDesktopApi(value: unknown): value is OphinionDesktopApi {
  return (
    isPlainRecord(value) &&
    typeof value.invoke === 'function' &&
    typeof value.subscribe === 'function'
  );
}

function isDesktopEndpoint(value: unknown): value is DesktopEndpoint {
  if (!isPlainRecord(value)) return false;
  if (value.kind !== 'unix' && value.kind !== 'pipe') return false;
  return typeof value.path === 'string' && value.path.length > 0;
}

function isDesktopConnectionDetails(value: unknown): value is DesktopConnectionDetails {
  if (!isPlainRecord(value)) return false;
  if (!isDesktopEndpoint(value.endpoint)) return false;
  return typeof value.token === 'string' && value.token.length > 0;
}

function isDesktopTransportEvent(value: unknown): value is DesktopTransportEvent {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'open':
      return true;
    case 'message':
      return typeof value.data === 'string';
    case 'close':
      return (
        (value.code === undefined || typeof value.code === 'number') &&
        (value.reason === undefined || typeof value.reason === 'string')
      );
    case 'error':
      return typeof value.message === 'string';
    default:
      return false;
  }
}

function isDesktopBridgeEvent(value: unknown): value is DesktopBridgeEvent {
  if (!isPlainRecord(value)) return false;
  if (value.kind === 'status') return isDesktopStatus(value.status);
  if (value.kind !== 'transport') return false;
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) return false;
  return isDesktopTransportEvent(value.event);
}

function sessionIdOf(value: unknown): string | null {
  if (!isPlainRecord(value)) return null;
  return typeof value.sessionId === 'string' && value.sessionId.length > 0 ? value.sessionId : null;
}

interface BufferedBridgeEvent {
  readonly sessionId: string;
  readonly event: DesktopTransportEvent;
}

/**
 * One bridge session mapped onto {@link WebSocketLike}. A fresh instance is created for each
 * host connection attempt; closing it releases the bridge event subscription and asks the host to
 * close the session.
 */
class BridgeTransportSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;

  private readonly api: OphinionDesktopApi;
  private readonly endpoint: DesktopEndpoint;
  private readonly onRemoved: () => void;
  private readonly buffered: BufferedBridgeEvent[] = [];
  private sessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private opened = false;
  private closeRequested = false;
  private terminated = false;

  constructor(api: OphinionDesktopApi, endpoint: DesktopEndpoint, onRemoved: () => void) {
    this.api = api;
    this.endpoint = endpoint;
    this.onRemoved = onRemoved;
    this.start();
  }

  send(data: string): void {
    const sessionId = this.sessionId;
    if (this.terminated || this.closeRequested || !this.opened || sessionId === null) {
      throw new Error(NOT_OPEN_MESSAGE);
    }
    let result: Promise<unknown>;
    try {
      result = this.api.invoke(DESKTOP_BRIDGE_COMMANDS.transportSend, { sessionId, data });
    } catch {
      throw new Error(SEND_FAILED_MESSAGE);
    }
    void Promise.resolve(result).catch(() => {
      if (this.terminated || this.closeRequested) return;
      this.onerror?.(new Error(SEND_FAILED_MESSAGE));
    });
  }

  close(code?: number, reason?: string): void {
    if (this.closeRequested) return;
    this.closeRequested = true;
    const sessionId = this.sessionId;
    this.terminated = true;
    this.releaseListener();
    this.buffered.length = 0;
    this.onRemoved();
    if (sessionId !== null) this.requestClose(sessionId);
    this.onclose?.({ type: 'close', code, reason });
  }

  private start(): void {
    try {
      const unsubscribe = this.api.subscribe((event) => this.handleBridgeEvent(event));
      this.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
    } catch {
      this.failOpen();
      return;
    }
    if (this.closeRequested) {
      this.releaseListener();
      return;
    }
    let result: Promise<unknown>;
    try {
      result = this.api.invoke(DESKTOP_BRIDGE_COMMANDS.transportOpen, {
        endpoint: this.endpoint,
      });
    } catch {
      this.failOpen();
      return;
    }
    void Promise.resolve(result).then(
      (response) => this.handleOpenResponse(response),
      () => {
        if (!this.closeRequested) this.failOpen();
      },
    );
  }

  private handleOpenResponse(response: unknown): void {
    const sessionId = sessionIdOf(response);
    if (sessionId === null) {
      if (this.closeRequested) {
        this.onRemoved();
        return;
      }
      this.failOpen();
      return;
    }
    if (this.terminated) {
      this.requestClose(sessionId);
      return;
    }
    this.sessionId = sessionId;
    if (this.closeRequested) {
      this.requestClose(sessionId);
      this.releaseListener();
      return;
    }
    const buffered = this.buffered.splice(0);
    for (const item of buffered) {
      if (this.terminated || this.closeRequested) return;
      if (item.sessionId === sessionId) this.dispatch(item.event);
    }
  }

  private handleBridgeEvent(event: DesktopBridgeEvent): void {
    if (this.terminated || this.closeRequested) return;
    if (!isDesktopBridgeEvent(event) || event.kind !== 'transport') return;
    if (this.sessionId === null) {
      if (this.buffered.length < MAX_BUFFERED_EVENTS) {
        this.buffered.push({ sessionId: event.sessionId, event: event.event });
      }
      return;
    }
    if (event.sessionId !== this.sessionId) return;
    this.dispatch(event.event);
  }

  private dispatch(event: DesktopTransportEvent): void {
    if (this.terminated || this.closeRequested) return;
    switch (event.type) {
      case 'open':
        if (this.opened) return;
        this.opened = true;
        this.onopen?.({ type: 'open' });
        return;
      case 'message':
        if (!this.opened) return;
        this.onmessage?.({ data: event.data });
        return;
      case 'error':
        this.onerror?.(new Error(event.message || DEFAULT_ERROR_MESSAGE));
        return;
      case 'close':
        this.handleRemoteClose(event);
        return;
    }
  }

  private handleRemoteClose(event: Extract<DesktopTransportEvent, { type: 'close' }>): void {
    if (this.terminated) return;
    this.terminated = true;
    this.closeRequested = true;
    this.releaseListener();
    this.buffered.length = 0;
    this.onRemoved();
    this.onclose?.({
      type: 'close',
      ...(event.code !== undefined ? { code: event.code } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
    });
  }

  private failOpen(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.releaseListener();
    this.buffered.length = 0;
    this.onRemoved();
    this.onerror?.(new Error(OPEN_FAILED_MESSAGE));
  }

  private requestClose(sessionId: string): void {
    try {
      const result = this.api.invoke(DESKTOP_BRIDGE_COMMANDS.transportClose, { sessionId });
      void Promise.resolve(result).catch(() => undefined);
    } catch {
      // Closing is best-effort; the desktop host also releases sessions on window teardown.
    }
  }

  private releaseListener(): void {
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe === null) return;
    try {
      unsubscribe();
    } catch {
      // The preload subscription is already detached when its cleanup throws.
    }
  }
}

/**
 * Resolves connection details through the preload bridge and returns the token plus a channel for
 * `WebSocketSyncHost`'s explicit `desktopBridge` option. The caller owns disposal.
 */
export async function createDesktopBridgeConnection(
  api: OphinionDesktopApi,
): Promise<DesktopBridgeConnection> {
  let response: unknown;
  try {
    response = await api.invoke(DESKTOP_BRIDGE_COMMANDS.connectionGet);
  } catch {
    // Never propagate preload/main rejection text: it can contain paths, stacks or secrets.
    throw new Error(DETAILS_FAILED_MESSAGE);
  }
  if (!isDesktopConnectionDetails(response)) {
    throw new Error(DETAILS_FAILED_MESSAGE);
  }
  const endpoint: DesktopEndpoint = { kind: response.endpoint.kind, path: response.endpoint.path };
  const token = response.token;
  let disposed = false;
  const sockets = new Set<BridgeTransportSocket>();
  const channel: DesktopBridgeChannel = {
    connect(): WebSocketLike {
      if (disposed) throw new Error(DISPOSED_MESSAGE);
      const socket = new BridgeTransportSocket(api, endpoint, () => {
        sockets.delete(socket);
      });
      sockets.add(socket);
      return socket;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const socket of Array.from(sockets)) socket.close();
      sockets.clear();
    },
  };
  return {
    endpoint,
    token,
    channel,
    dispose: () => channel.dispose(),
  };
}
