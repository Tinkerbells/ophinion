import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  RUNTIME_DAEMON_ID_MAX_LENGTH,
  RUNTIME_HELLO_TYPE,
  RUNTIME_SERVER_VERSION_MAX_LENGTH,
  RUNTIME_WELCOME_TYPE,
  isSupportedRuntimeProtocolVersion,
} from '@ophinion/protocol/runtime/descriptor';
import { RuntimeHelloSchema } from '@ophinion/protocol/runtime/schemas';
import { createSyncErrorEnvelope } from '@ophinion/protocol/sync/errors';
import { SyncDomainError, toInternalErrorEnvelope } from '../sync/index.js';
import type { McpHttpRequest, McpHttpResponse } from '../llm/mcp-server.js';
import { RuntimeConnection } from './connection.js';
import {
  cleanupUnixEndpoint,
  prepareUnixEndpoint,
  runtimeEndpointWebSocketUrl,
  secureUnixSocket,
  type RuntimeEndpoint,
} from './endpoint.js';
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
const INTERNAL_MCP_PATH = '/internal/mcp';
const MAX_INTERNAL_MCP_BODY_BYTES = 1024 * 1024;

export interface RuntimeAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  /** Bound local IPC endpoint when the IPC listener is enabled. */
  readonly endpoint?: RuntimeEndpoint;
  /** Task-scoped internal MCP HTTP endpoint when the server exposes one. */
  readonly mcpUrl?: string;
}

export interface RuntimeServerOptions {
  authenticator: RuntimeTokenAuthenticator;
  dispatcher: RuntimeDispatcher;
  serverVersion: string;
  /** Stable non-secret daemon identity exposed in runtime.welcome for catalog cache scoping. */
  daemonId?: string;
  /** Resolved local IPC endpoint; when present the same protocol is served over it. */
  endpoint?: RuntimeEndpoint;
  /** Enables the loopback TCP listener. Defaults to true when no endpoint is configured. */
  tcp?: boolean;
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
  /** Handles authenticated task MCP JSON-RPC requests on `POST /internal/mcp`. */
  mcpHandler?: (
    request: McpHttpRequest,
    options?: { expectedTaskId?: string },
  ) => Promise<McpHttpResponse>;
}

class RequestBodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds size limit');
    this.name = 'RequestBodyTooLargeError';
  }
}

function readBoundedRequestBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(error);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        fail(new RequestBodyTooLargeError());
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (error: unknown): void => fail(error);
    const onAborted = (): void => fail(new Error('Request aborted'));
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAborted);
  });
}

function internalMcpErrorBody(code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: null, error: { code, message } };
}

function writeJsonResponse(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) response.setHeader(name, value);
  }
  response.end(JSON.stringify(body));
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

function resolveDaemonId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > RUNTIME_DAEMON_ID_MAX_LENGTH ||
    value.trim().length === 0
  ) {
    throw new RangeError('RuntimeServer daemonId must be a bounded non-empty string');
  }
  return value;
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
  private readonly daemonId: string | undefined;
  private readonly endpoint: RuntimeEndpoint | undefined;
  private readonly tcpEnabled: boolean;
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
  private readonly mcpHandler: RuntimeServerOptions['mcpHandler'];
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<WebSocket, RuntimeConnection>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private tcpServer: HttpServer | undefined;
  private ipcServer: HttpServer | undefined;
  private mcpServer: HttpServer | undefined;
  private boundEndpoint: RuntimeEndpoint | undefined;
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
    this.daemonId = resolveDaemonId(options.daemonId);
    if (options.endpoint !== undefined) {
      if (
        (options.endpoint.kind !== 'unix' && options.endpoint.kind !== 'pipe') ||
        typeof options.endpoint.path !== 'string' ||
        options.endpoint.path.length === 0
      ) {
        throw new RangeError('RuntimeServer endpoint requires a valid kind and path');
      }
      this.endpoint = { kind: options.endpoint.kind, path: options.endpoint.path };
    } else {
      this.endpoint = undefined;
    }
    this.tcpEnabled = options.tcp ?? this.endpoint === undefined;
    if (!this.tcpEnabled && this.endpoint === undefined) {
      throw new TypeError('RuntimeServer requires at least one listener');
    }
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
    this.mcpHandler = options.mcpHandler;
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

  private createListenerServer(): HttpServer {
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response);
    });
    server.on('upgrade', this.handleUpgrade);
    server.on('clientError', (error, socket) => {
      this.report('clientError', error);
      socket.destroy();
    });
    return server;
  }

  private createMcpListenerServer(): HttpServer {
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response);
    });
    server.on('clientError', (error, socket) => {
      this.report('mcpClientError', error);
      socket.destroy();
    });
    return server;
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const pathname = request.url?.split('?', 1)[0];
    if (pathname !== INTERNAL_MCP_PATH || request.method !== 'POST' || !this.mcpHandler) {
      response.statusCode = 404;
      response.end();
      return;
    }
    await this.handleMcpHttpRequest(request, response, this.mcpHandler);
  }

  private async handleMcpHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
    handler: NonNullable<RuntimeServerOptions['mcpHandler']>,
  ): Promise<void> {
    const controller = new AbortController();
    const abort = (): void => {
      if (!controller.signal.aborted) controller.abort();
    };
    const onResponseClose = (): void => {
      if (!response.writableEnded) abort();
    };
    request.once('aborted', abort);
    response.once('close', onResponseClose);
    try {
      let body: string;
      try {
        body = await readBoundedRequestBody(request, MAX_INTERNAL_MCP_BODY_BYTES);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          request.resume();
          writeJsonResponse(response, 413, internalMcpErrorBody(-32600, 'Request too large'));
          return;
        }
        if (!controller.signal.aborted) this.report('internal-mcp-body', error);
        return;
      }
      const rawAuthorization = request.headers.authorization;
      const authorization = Array.isArray(rawAuthorization)
        ? rawAuthorization[0]
        : rawAuthorization;
      const result = await handler(
        {
          ...(authorization !== undefined ? { authorization } : {}),
          body,
          signal: controller.signal,
        },
        {},
      );
      if (response.writableEnded || response.destroyed) return;
      writeJsonResponse(response, result.status, result.body);
    } catch (error) {
      if (!controller.signal.aborted) this.report('internal-mcp', error);
      if (!response.headersSent && !response.writableEnded) {
        writeJsonResponse(response, 500, internalMcpErrorBody(-32603, 'Internal error'));
      } else if (!response.writableEnded) {
        response.end();
      }
    } finally {
      request.off('aborted', abort);
      response.off('close', onResponseClose);
    }
  }

  private listenOn(server: HttpServer, host: string, port: number): Promise<void> {
    return new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  private listenTcp(server: HttpServer): Promise<void> {
    return this.listenOn(server, this.host, this.port);
  }

  private listenEndpoint(server: HttpServer, endpoint: RuntimeEndpoint): Promise<string> {
    return new Promise<string>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const bound = server.address();
        resolveListen(typeof bound === 'string' && bound.length > 0 ? bound : endpoint.path);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(endpoint.path);
    });
  }

  private closeListener(server: HttpServer): Promise<void> {
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  }

  private buildAddress(): RuntimeAddress {
    const tcpBound = this.tcpServer?.address();
    if (this.tcpEnabled && tcpBound !== null && typeof tcpBound === 'object') {
      return {
        host: tcpBound.address,
        port: tcpBound.port,
        url: `ws://${bracketHost(tcpBound.address)}:${tcpBound.port}`,
        ...(this.boundEndpoint !== undefined ? { endpoint: this.boundEndpoint } : {}),
        ...(this.mcpHandler !== undefined
          ? {
              mcpUrl: `http://${bracketHost(tcpBound.address)}:${tcpBound.port}${INTERNAL_MCP_PATH}`,
            }
          : {}),
      };
    }
    if (this.boundEndpoint !== undefined) {
      const mcpBound = this.mcpServer?.address();
      const mcpUrl =
        mcpBound !== null && typeof mcpBound === 'object'
          ? `http://${bracketHost(mcpBound.address)}:${mcpBound.port}${INTERNAL_MCP_PATH}`
          : undefined;
      return {
        host: '127.0.0.1',
        port: 0,
        url: runtimeEndpointWebSocketUrl(this.boundEndpoint),
        endpoint: this.boundEndpoint,
        ...(mcpUrl !== undefined ? { mcpUrl } : {}),
      };
    }
    throw new Error('Runtime server did not expose a listening address');
  }

  start(): Promise<RuntimeAddress> {
    if (this.stopPromise || this.closed) {
      return Promise.reject(
        new SyncDomainError({ code: 'unavailable', message: 'Runtime server is shut down' }),
      );
    }
    if (this.startPromise) return this.startPromise;
    if (this.started && this.currentAddress) return Promise.resolve(this.currentAddress);
    this.startPromise = this.doStart().catch((error: unknown) => {
      this.startPromise = undefined;
      throw error;
    });
    return this.startPromise;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new SyncDomainError({ code: 'unavailable', message: 'Runtime server is shut down' });
    }
  }

  private async startIpcListener(servers: HttpServer[]): Promise<void> {
    const endpoint = this.endpoint;
    if (endpoint === undefined) return;
    if (endpoint.kind === 'unix') await prepareUnixEndpoint(endpoint);
    const server = this.createListenerServer();
    this.ipcServer = server;
    servers.push(server);
    const boundPath = await this.listenEndpoint(server, endpoint);
    this.boundEndpoint = { kind: endpoint.kind, path: boundPath };
    if (endpoint.kind === 'unix') await secureUnixSocket(boundPath);
    this.ensureOpen();
  }

  private async startTcpListener(servers: HttpServer[]): Promise<void> {
    if (!this.tcpEnabled) return;
    const server = this.createListenerServer();
    this.tcpServer = server;
    servers.push(server);
    await this.listenTcp(server);
    this.ensureOpen();
  }

  private async startMcpListener(servers: HttpServer[]): Promise<void> {
    if (this.mcpHandler === undefined || this.tcpEnabled) return;
    const server = this.createMcpListenerServer();
    this.mcpServer = server;
    servers.push(server);
    await this.listenOn(server, DEFAULT_HOST, 0);
    this.ensureOpen();
  }

  private async doStart(): Promise<RuntimeAddress> {
    this.ensureOpen();
    const servers: HttpServer[] = [];
    try {
      await this.startIpcListener(servers);
      await this.startTcpListener(servers);
      await this.startMcpListener(servers);
      const address = this.buildAddress();
      this.started = true;
      this.currentAddress = address;
      this.startHeartbeat();
      return address;
    } catch (error) {
      await Promise.all(servers.map((server) => this.closeListener(server).catch(() => undefined)));
      if (this.boundEndpoint?.kind === 'unix') {
        await cleanupUnixEndpoint(this.boundEndpoint).catch(() => undefined);
      }
      this.boundEndpoint = undefined;
      this.ipcServer = undefined;
      this.tcpServer = undefined;
      this.mcpServer = undefined;
      throw error;
    }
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
        ...(this.daemonId !== undefined ? { daemonId: this.daemonId } : {}),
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
    const listenerServers = [this.tcpServer, this.ipcServer, this.mcpServer].filter(
      (server): server is HttpServer => server !== undefined,
    );
    const listenerClosed = Promise.all(
      listenerServers.map((server) => this.closeListener(server)),
    ).then(() => undefined);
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
    if (this.boundEndpoint?.kind === 'unix') {
      await cleanupUnixEndpoint(this.boundEndpoint).catch(() => undefined);
    }
    try {
      this.wss.close();
    } catch {
      // The noServer WebSocketServer may already be closed.
    }
    this.started = false;
    this.currentAddress = undefined;
    this.boundEndpoint = undefined;
    this.tcpServer = undefined;
    this.ipcServer = undefined;
    this.mcpServer = undefined;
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
