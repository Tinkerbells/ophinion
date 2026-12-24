import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  RUNTIME_HELLO_TYPE,
  RUNTIME_SERVER_VERSION_MAX_LENGTH,
  RUNTIME_WELCOME_TYPE,
  isSupportedRuntimeProtocolVersion,
} from '@ophinion/protocol/runtime/descriptor';
import { RuntimeHelloSchema } from '@ophinion/protocol/runtime/schemas';
import { createSyncErrorEnvelope } from '@ophinion/protocol/sync/errors';
import { SyncDomainError, toInternalErrorEnvelope } from '../sync/index.js';
import { RuntimeConnection } from './connection.js';
import { extractRequestId, sendRuntimeError, type RuntimeDispatcher } from './routes.js';
import type { RuntimeTokenAuthenticator } from './token.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_PAYLOAD_HEADROOM_BYTES = 64 * 1024;
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const DEFAULT_CLOSE_GRACE_MS = 1_000;
const MAX_MESSAGE_TYPE_LENGTH = 128;

export interface RuntimeAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface RuntimeServerOptions {
  authenticator: RuntimeTokenAuthenticator;
  dispatcher: RuntimeDispatcher;
  serverVersion: string;
  host?: string;
  port?: number;
  allowedOrigins?: readonly string[];
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxFrameBytes?: number;
  maxPayloadBytes?: number;
  maxConnections?: number;
  shutdownTimeoutMs?: number;
  closeGraceMs?: number;
  onError?: (error: unknown, context: string) => void;
  onConnectionClosed?: (connection: RuntimeConnection) => void | Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function bracketHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.end();
  } catch {
    socket.destroy();
  }
}

function matchesAllowlist(origin: URL, allowedOrigins: readonly string[]): boolean {
  for (const allowed of allowedOrigins) {
    const trimmed = allowed.trim();
    if (trimmed.length === 0) continue;
    try {
      if (new URL(trimmed).origin === origin.origin) return true;
    } catch {
      if (trimmed === origin.href) return true;
    }
  }
  return false;
}

function isDefaultLoopbackOrigin(origin: URL): boolean {
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false;
  const hostname = origin.hostname.toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

/**
 * Browser origin policy: requests without `Origin` are allowed; an explicit allowlist replaces
 * the default loopback origins (`http`/`https` on localhost/127.0.0.1/::1 at any port).
 */
export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins?: readonly string[],
): boolean {
  if (origin === undefined) return true;
  if (origin.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return allowedOrigins !== undefined
    ? matchesAllowlist(parsed, allowedOrigins)
    : isDefaultLoopbackOrigin(parsed);
}

/** Local HTTP server plus `ws` noServer endpoint with origin, frame, auth and lifecycle bounds. */
export class RuntimeServer {
  private readonly authenticator: RuntimeTokenAuthenticator;
  private readonly dispatcher: RuntimeDispatcher;
  private readonly serverVersion: string;
  private readonly host: string;
  private readonly port: number;
  private readonly allowedOrigins: readonly string[] | undefined;
  private readonly handshakeTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxConnections: number;
  private readonly shutdownTimeoutMs: number;
  private readonly closeGraceMs: number;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly onConnectionClosed:
    ((connection: RuntimeConnection) => void | Promise<void>) | undefined;
  private readonly httpServer: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<WebSocket, RuntimeConnection>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private started = false;
  private closed = false;
  private currentAddress: RuntimeAddress | undefined;
  private startPromise: Promise<RuntimeAddress> | undefined;
  private stopPromise: Promise<void> | undefined;
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(options: RuntimeServerOptions) {
    if (!options.authenticator) throw new TypeError('RuntimeServer requires an authenticator');
    if (!options.dispatcher) throw new TypeError('RuntimeServer requires a dispatcher');
    if (
      typeof options.serverVersion !== 'string' ||
      options.serverVersion.length === 0 ||
      options.serverVersion.length > RUNTIME_SERVER_VERSION_MAX_LENGTH
    ) {
      throw new RangeError('RuntimeServer requires a bounded serverVersion');
    }
    this.authenticator = options.authenticator;
    this.dispatcher = options.dispatcher;
    this.serverVersion = options.serverVersion;
    this.host = options.host ?? DEFAULT_HOST;
    if (this.host.trim().length === 0) throw new RangeError('RuntimeServer host must not be empty');
    this.port = options.port ?? 0;
    if (!Number.isSafeInteger(this.port) || this.port < 0 || this.port > 65_535) {
      throw new RangeError('RuntimeServer port must be an integer in [0, 65535]');
    }
    this.allowedOrigins = options.allowedOrigins
      ? options.allowedOrigins.map((origin) => origin.trim()).filter((origin) => origin.length > 0)
      : undefined;
    this.handshakeTimeoutMs = positiveInteger(
      options.handshakeTimeoutMs,
      DEFAULT_HANDSHAKE_TIMEOUT_MS,
      'handshakeTimeoutMs',
    );
    const heartbeat = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!Number.isSafeInteger(heartbeat) || heartbeat < 0) {
      throw new RangeError('heartbeatIntervalMs must be a non-negative integer');
    }
    this.heartbeatIntervalMs = heartbeat;
    this.maxFrameBytes = positiveInteger(
      options.maxFrameBytes,
      DEFAULT_MAX_FRAME_BYTES,
      'maxFrameBytes',
    );
    const hardLimit =
      options.maxPayloadBytes ?? this.maxFrameBytes + DEFAULT_PAYLOAD_HEADROOM_BYTES;
    if (!Number.isSafeInteger(hardLimit) || hardLimit < this.maxFrameBytes) {
      throw new RangeError('maxPayloadBytes must be an integer at least maxFrameBytes');
    }
    this.maxConnections = positiveInteger(
      options.maxConnections,
      DEFAULT_MAX_CONNECTIONS,
      'maxConnections',
    );
    this.shutdownTimeoutMs = positiveInteger(
      options.shutdownTimeoutMs,
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      'shutdownTimeoutMs',
    );
    this.closeGraceMs = positiveInteger(
      options.closeGraceMs,
      DEFAULT_CLOSE_GRACE_MS,
      'closeGraceMs',
    );
    this.onError =
      options.onError ??
      ((error) => console.error('[ophinion/daemon] runtime server error', error));
    this.onConnectionClosed = options.onConnectionClosed;
    this.httpServer = createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });
    this.httpServer.on('upgrade', this.handleUpgrade);
    this.httpServer.on('clientError', (error, socket) => {
      this.report('clientError', error);
      socket.destroy();
    });
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: hardLimit,
      perMessageDeflate: false,
      clientTracking: false,
    });
    this.wss.on('error', (error) => this.report('wss', error));
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  address(): RuntimeAddress | undefined {
    return this.currentAddress;
  }

  start(): Promise<RuntimeAddress> {
    if (this.stopPromise || this.closed) {
      return Promise.reject(
        new SyncDomainError({ code: 'unavailable', message: 'Runtime server is shut down' }),
      );
    }
    if (this.startPromise) return this.startPromise;
    if (this.started && this.currentAddress) return Promise.resolve(this.currentAddress);
    let resolveStart!: (address: RuntimeAddress) => void;
    let rejectStart!: (reason: unknown) => void;
    const promise = new Promise<RuntimeAddress>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    this.startPromise = promise;
    const onError = (error: Error): void => {
      this.httpServer.off('listening', onListening);
      this.startPromise = undefined;
      rejectStart(error);
    };
    const onListening = (): void => {
      this.httpServer.off('error', onError);
      if (this.closed) {
        this.httpServer.close();
        this.startPromise = undefined;
        rejectStart(
          new SyncDomainError({ code: 'unavailable', message: 'Runtime server is shut down' }),
        );
        return;
      }
      const bound = this.httpServer.address();
      if (bound === null || typeof bound === 'string') {
        this.startPromise = undefined;
        rejectStart(new Error('Runtime server did not expose a TCP address'));
        return;
      }
      const address: RuntimeAddress = {
        host: bound.address,
        port: bound.port,
        url: `ws://${bracketHost(bound.address)}:${bound.port}`,
      };
      this.started = true;
      this.currentAddress = address;
      this.startHeartbeat();
      resolveStart(address);
    };
    this.httpServer.once('error', onError);
    this.httpServer.once('listening', onListening);
    this.httpServer.listen(this.port, this.host);
    return promise;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.closed = true;
    this.stopPromise = this.doStop();
    return this.stopPromise;
  }

  private report(context: string, error: unknown): void {
    try {
      this.onError(error, context);
    } catch (reporterError) {
      console.error('[ophinion/daemon] runtime server error reporter failed', reporterError);
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatIntervalMs === 0 || this.heartbeat !== undefined) return;
    this.heartbeat = setInterval(() => {
      for (const connection of this.connections.values()) {
        if (!connection.isOpen) continue;
        if (connection.awaitingPong) {
          connection.terminate();
          continue;
        }
        connection.awaitingPong = true;
        try {
          connection.socket.ping();
        } catch {
          connection.terminate();
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  private handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => undefined);
    if (this.closed || !this.started) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    const rawOrigin = request.headers.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (!isOriginAllowed(origin, this.allowedOrigins)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (this.connections.size >= this.maxConnections) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        if (this.closed) {
          try {
            ws.close(1001, 'Daemon shutting down');
          } catch {
            // Socket already closing.
          }
          return;
        }
        this.accept(ws);
      });
    } catch (error) {
      this.report('upgrade', error);
      try {
        socket.destroy();
      } catch {
        // Already destroyed.
      }
    }
  };

  private accept(ws: WebSocket): void {
    const connection = new RuntimeConnection(ws, this.closeGraceMs);
    this.connections.set(ws, connection);
    const timer = setTimeout(() => {
      if (connection.authenticated || connection.closed) return;
      sendRuntimeError(
        connection,
        undefined,
        createSyncErrorEnvelope({
          code: 'unauthorized',
          message: 'Runtime handshake timed out',
        }),
      );
      connection.close(1008, 'unauthorized');
    }, this.handshakeTimeoutMs);
    timer.unref?.();
    connection.setHandshakeTimer(timer);
    ws.on('pong', () => {
      connection.awaitingPong = false;
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      this.enqueueFrame(connection, data, isBinary);
    });
    ws.on('error', () => undefined);
    ws.on('close', () => {
      this.handleClosed(connection);
    });
  }

  private enqueueFrame(connection: RuntimeConnection, data: RawData, isBinary: boolean): void {
    const run = (): Promise<void> => this.handleFrame(connection, data, isBinary);
    const task = connection.authenticated ? run() : connection.authQueue.then(run, run);
    if (!connection.authenticated)
      connection.authQueue = task.then(
        () => undefined,
        () => undefined,
      );
    const tracked = task
      .catch((error: unknown) => this.report('message', error))
      .finally(() => {
        this.inFlight.delete(tracked);
      });
    this.inFlight.add(tracked);
  }

  private async handleFrame(
    connection: RuntimeConnection,
    data: RawData,
    isBinary: boolean,
  ): Promise<void> {
    try {
      const buffer = rawDataToBuffer(data);
      if (buffer.byteLength > this.maxFrameBytes) {
        sendRuntimeError(
          connection,
          undefined,
          createSyncErrorEnvelope({ code: 'too_large', message: 'Frame exceeds size limit' }),
        );
        return;
      }
      if (isBinary) {
        sendRuntimeError(
          connection,
          undefined,
          createSyncErrorEnvelope({ code: 'invalid_request', message: 'Text frames required' }),
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.toString('utf8'));
      } catch {
        sendRuntimeError(
          connection,
          undefined,
          createSyncErrorEnvelope({ code: 'invalid_request', message: 'Malformed JSON frame' }),
        );
        return;
      }
      if (!isRecord(parsed)) {
        sendRuntimeError(
          connection,
          undefined,
          createSyncErrorEnvelope({
            code: 'invalid_request',
            message: 'Message must be an object',
          }),
        );
        return;
      }
      const type = parsed.type;
      if (typeof type !== 'string' || type.length === 0 || type.length > MAX_MESSAGE_TYPE_LENGTH) {
        sendRuntimeError(
          connection,
          extractRequestId(parsed),
          createSyncErrorEnvelope({ code: 'invalid_request', message: 'Message type is required' }),
        );
        return;
      }
      const requestId = extractRequestId(parsed);
      if (!connection.authenticated) {
        if (type !== RUNTIME_HELLO_TYPE) {
          this.rejectUnauthenticated(connection, requestId);
          return;
        }
        this.handleHello(connection, parsed, requestId);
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
      await this.dispatcher.dispatch(connection, parsed);
    } catch (error) {
      this.report('frame', error);
      sendRuntimeError(connection, undefined, toInternalErrorEnvelope());
    }
  }

  private rejectUnauthenticated(
    connection: RuntimeConnection,
    requestId: string | undefined,
  ): void {
    sendRuntimeError(
      connection,
      requestId,
      createSyncErrorEnvelope({ code: 'unauthorized', message: 'Authentication required' }),
    );
    connection.close(1008, 'unauthorized');
  }

  private handleHello(
    connection: RuntimeConnection,
    raw: Record<string, unknown>,
    rawRequestId: string | undefined,
  ): void {
    if (
      raw.protocolVersion !== undefined &&
      !isSupportedRuntimeProtocolVersion(raw.protocolVersion)
    ) {
      sendRuntimeError(
        connection,
        rawRequestId,
        createSyncErrorEnvelope({
          code: 'unsupported',
          message: 'Unsupported runtime protocol version',
          domainCode: 'protocol_version',
        }),
      );
      connection.close(1008, 'unsupported');
      return;
    }
    if (typeof raw.token !== 'string' || !this.authenticator.verify(raw.token)) {
      sendRuntimeError(
        connection,
        rawRequestId,
        createSyncErrorEnvelope({ code: 'unauthorized', message: 'Invalid runtime token' }),
      );
      connection.close(1008, 'unauthorized');
      return;
    }
    const parsed = RuntimeHelloSchema.safeParse(raw);
    if (!parsed.success) {
      sendRuntimeError(
        connection,
        rawRequestId,
        createSyncErrorEnvelope({ code: 'invalid_request', message: 'Invalid runtime.hello' }),
      );
      return;
    }
    connection.markAuthenticated(parsed.data.clientId);
    connection.send({
      type: RUNTIME_WELCOME_TYPE,
      payload: {
        requestId: parsed.data.requestId,
        protocolVersion: parsed.data.protocolVersion,
        serverVersion: this.serverVersion,
        connectionId: connection.id,
      },
    });
  }

  private handleClosed(connection: RuntimeConnection): void {
    this.connections.delete(connection.socket);
    connection.markClosed();
    const cleanup = (async (): Promise<void> => {
      try {
        await this.onConnectionClosed?.(connection);
      } catch (error) {
        this.report('connectionClose', error);
      }
    })();
    this.pendingCleanups.add(cleanup);
    void cleanup.finally(() => {
      this.pendingCleanups.delete(cleanup);
    });
  }

  private async doStop(): Promise<void> {
    this.stopHeartbeat();
    this.httpServer.off('upgrade', this.handleUpgrade);
    let resolveListener!: () => void;
    const listenerClosed = new Promise<void>((resolve) => {
      resolveListener = resolve;
    });
    if (this.started || this.httpServer.listening) {
      this.httpServer.close(() => resolveListener());
      this.httpServer.closeAllConnections?.();
    } else {
      resolveListener();
    }
    const closePromises: Promise<void>[] = [];
    for (const connection of this.connections.values()) {
      connection.clearHandshakeTimer();
      closePromises.push(connection.whenClosed());
      connection.close(1001, 'Daemon shutting down');
    }
    await this.settleWithin(
      Promise.allSettled([...this.inFlight, ...closePromises, listenerClosed]),
      this.shutdownTimeoutMs,
    );
    for (const connection of [...this.connections.values()]) {
      connection.terminate();
    }
    await this.settleWithin(
      Promise.allSettled([...closePromises, ...this.pendingCleanups]),
      this.shutdownTimeoutMs,
    );
    await this.settleWithin(listenerClosed, this.shutdownTimeoutMs);
    try {
      this.wss.close();
    } catch {
      // The noServer WebSocketServer may already be closed.
    }
    this.started = false;
    this.currentAddress = undefined;
  }

  private async settleWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
    let resolveTimer!: () => void;
    const timerPromise = new Promise<void>((resolve) => {
      resolveTimer = resolve;
    });
    const handle = setTimeout(resolveTimer, timeoutMs);
    handle.unref?.();
    try {
      await Promise.race([
        work.then(
          () => undefined,
          () => undefined,
        ),
        timerPromise,
      ]);
    } finally {
      clearTimeout(handle);
    }
  }
}

export function createRuntimeServer(options: RuntimeServerOptions): RuntimeServer {
  return new RuntimeServer(options);
}
