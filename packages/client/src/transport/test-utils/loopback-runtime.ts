import { once } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
const DEFAULT_WAIT_TIMEOUT_MS = 3_000;

export type LoopbackMessage = Record<string, unknown>;

export interface WaitOptions {
  timeoutMs?: number;
  /** Appends context such as completed test phases to watchdog failures. */
  describe?: () => string;
}

interface MessageWaiter {
  readonly predicate: (message: LoopbackMessage) => boolean;
  readonly resolve: (message: LoopbackMessage) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface ConnectionWaiter {
  readonly resolve: (connection: LoopbackConnection) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function timeoutError(
  label: string,
  timeoutMs: number,
  describe: (() => string) | undefined,
  detail: string,
): Error {
  const context = describe?.();
  const prefix = `Watchdog timeout after ${timeoutMs}ms waiting for ${label}`;
  const contextPart = context ? '; ' + context : '';
  return new Error(prefix + contextPart + '; ' + detail);
}

/**
 * One server-side WebSocket connection. Tests script the daemon side by awaiting requests and
 * sending welcome, sync responses, live updates or malformed frames explicitly.
 */
export class LoopbackConnection {
  readonly id: string;
  readonly received: LoopbackMessage[] = [];
  private readonly socket: WebSocket;
  private readonly onClosed: (connection: LoopbackConnection) => void;
  private readonly queue: LoopbackMessage[] = [];
  private readonly waiters = new Set<MessageWaiter>();
  private closedState = false;

  constructor(id: string, socket: WebSocket, onClosed: (connection: LoopbackConnection) => void) {
    this.id = id;
    this.socket = socket;
    this.onClosed = onClosed;
    socket.on('message', (data) =>
      this.emitMessage(JSON.parse(data.toString()) as LoopbackMessage),
    );
    socket.once('close', () => this.markClosed());
    socket.on('error', () => socket.terminate());
  }

  get closed(): boolean {
    return this.closedState;
  }

  /** Sends one `{ type, payload }` server frame. */
  send(frame: LoopbackMessage): void {
    this.sendRaw(JSON.stringify(frame));
  }

  sendRaw(text: string): void {
    if (this.closedState) throw new Error(`Loopback connection ${this.id} is closed`);
    this.socket.send(text);
  }

  /** Abruptly tears down the socket without a WebSocket close handshake. */
  drop(): void {
    this.socket.terminate();
  }

  /** Waits for the next unconsumed message matching the predicate. */
  waitForMessage(
    label: string,
    predicate: (message: LoopbackMessage) => boolean = () => true,
    options: WaitOptions = {},
  ): Promise<LoopbackMessage> {
    const existing = this.queue.findIndex(predicate);
    if (existing >= 0) {
      const [message] = this.queue.splice(existing, 1);
      if (message) return Promise.resolve(message);
    }
    if (this.closedState) {
      return Promise.reject(
        new Error(
          `Loopback connection ${this.id} closed before ${label}; received: ${this.describeReceived()}`,
        ),
      );
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const { promise, resolve, reject } = createDeferred<LoopbackMessage>();
    const waiter: MessageWaiter = {
      predicate,
      resolve: (message) => {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        resolve(message);
      },
      reject: (error) => {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        reject(error);
      },
      timer: undefined,
    };
    waiter.timer = setTimeout(() => {
      waiter.reject(
        timeoutError(label, timeoutMs, options.describe, `received: ${this.describeReceived()}`),
      );
    }, timeoutMs);
    this.waiters.add(waiter);
    return promise;
  }

  private describeReceived(): string {
    const types = this.received.map((message) =>
      typeof message.type === 'string' ? message.type : 'unknown',
    );
    return types.length > 0 ? types.join(', ') : 'no messages';
  }

  private emitMessage(message: LoopbackMessage): void {
    this.received.push(message);
    for (const waiter of this.waiters) {
      if (!waiter.predicate(message)) continue;
      waiter.resolve(message);
      return;
    }
    this.queue.push(message);
  }

  private markClosed(): void {
    if (this.closedState) return;
    this.closedState = true;
    for (const waiter of Array.from(this.waiters)) {
      waiter.reject(
        new Error(
          `Loopback connection ${this.id} closed while waiting; received: ${this.describeReceived()}`,
        ),
      );
    }
    this.waiters.clear();
    this.onClosed(this);
  }
}

/** Real loopback WebSocket endpoint for deterministic client transport tests. */
export class LoopbackRuntime {
  readonly connections: LoopbackConnection[] = [];
  url = '';
  private readonly server: WebSocketServer;
  private readonly pendingConnections: LoopbackConnection[] = [];
  private readonly connectionWaiters = new Set<ConnectionWaiter>();
  private readonly changeListeners = new Set<() => void>();
  private connectionCounter = 0;
  private closing = false;

  private constructor(server: WebSocketServer) {
    this.server = server;
    server.on('connection', (socket) => this.handleConnection(socket));
  }

  static async start(): Promise<LoopbackRuntime> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const runtime = new LoopbackRuntime(server);
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Loopback runtime did not bind a TCP port');
    }
    runtime.url = `ws://127.0.0.1:${address.port}/runtime`;
    return runtime;
  }

  get openConnections(): LoopbackConnection[] {
    return this.connections.filter((connection) => !connection.closed);
  }

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  nextConnection(label: string, options: WaitOptions = {}): Promise<LoopbackConnection> {
    if (this.closing) {
      return Promise.reject(new Error(`Loopback runtime closing before ${label}`));
    }
    const queued = this.pendingConnections.shift();
    if (queued) return Promise.resolve(queued);
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const { promise, resolve, reject } = createDeferred<LoopbackConnection>();
    const waiter: ConnectionWaiter = {
      resolve: (connection) => {
        clearTimeout(waiter.timer);
        this.connectionWaiters.delete(waiter);
        resolve(connection);
      },
      reject: (error) => {
        clearTimeout(waiter.timer);
        this.connectionWaiters.delete(waiter);
        reject(error);
      },
      timer: undefined,
    };
    waiter.timer = setTimeout(() => {
      waiter.reject(
        timeoutError(
          label,
          timeoutMs,
          options.describe,
          `connections opened: ${this.connections.length}`,
        ),
      );
    }, timeoutMs);
    this.connectionWaiters.add(waiter);
    return promise;
  }

  async close(): Promise<void> {
    this.closing = true;
    const closingError = new Error('Loopback runtime closed');
    for (const waiter of Array.from(this.connectionWaiters)) waiter.reject(closingError);
    this.connectionWaiters.clear();
    for (const socket of this.server.clients) socket.terminate();
    const closed = once(this.server, 'close');
    this.server.close();
    await closed;
    this.changeListeners.clear();
  }

  private notify(): void {
    for (const listener of Array.from(this.changeListeners)) {
      listener();
    }
  }

  private handleConnection(socket: WebSocket): void {
    if (this.closing) {
      socket.terminate();
      return;
    }
    const connection = new LoopbackConnection(`conn-${++this.connectionCounter}`, socket, () => {
      if (!this.closing) this.notify();
    });
    this.connections.push(connection);
    const waiter = this.connectionWaiters.values().next();
    if (waiter.done) {
      this.pendingConnections.push(connection);
    } else {
      waiter.value.resolve(connection);
    }
    this.notify();
  }
}
