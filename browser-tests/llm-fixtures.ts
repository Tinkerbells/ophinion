// Deterministic local fake HTTP provider and fake harness for LLM acceptance browser tests.
// No external model/provider requests: the browser talks only to the exported app origin and the
// isolated loopback daemon, while the daemon talks to this loopback fake provider.

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';

import {
  parseFrame,
  readDaemonLog,
  startIsolatedDaemon,
  type DaemonHandle,
  type NetworkObservation,
} from './practice-fixtures';

export { expect, readDaemonLog, startIsolatedDaemon };
export type { DaemonHandle };

export const FAKE_PROVIDER_SECRET = 'sk-provider-secret-value-123';
export const FAKE_PROVIDER_RAW_BODY =
  'raw-provider-body-marker /home/voiduser/secret-body-marker token=provider-body-token';

export interface FakeProviderModel {
  readonly id: string;
  readonly label?: string;
}

export interface FakeProviderChatRequest {
  readonly index: number;
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly authorization: string | null;
  readonly stream: boolean;
  aborted: boolean;
}

export interface FakeStreamChunk {
  readonly content?: string;
  readonly reasoning_content?: string;
}

export interface FakeStreamScript {
  readonly chunks: readonly FakeStreamChunk[];
  /**
   * When true, the provider waits for `releaseStreamStep(requestIndex, step)` before writing
   * each chunk (steps 0..chunks.length-1) and before the ending (step chunks.length).
   */
  readonly hold?: boolean;
  /** Ending after the scripted chunks. `hold` keeps the stream open until the client aborts. */
  readonly ending?: 'done' | 'fail' | 'hold';
  /** Delay between chunks when not holding; defaults to zero. */
  readonly intervalMs?: number;
}

export type FakeStreamPlan = (request: FakeProviderChatRequest) => FakeStreamScript | null;

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function createDeferred(): Deferred {
  return Promise.withResolvers<void>();
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

interface ParsedChatBody {
  readonly model?: unknown;
  readonly messages?: unknown;
  readonly stream?: unknown;
}

function parseChatBody(raw: string): ParsedChatBody | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value === 'object' && value !== null) return value as ParsedChatBody;
  } catch {
    // Malformed JSON is rejected by the caller.
  }
  return null;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function waitEither(ms: number, closed: Promise<void>): Promise<'timeout' | 'closed'> {
  const { promise: timeout, resolve } = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => resolve('timeout'), ms);
  try {
    return await Promise.race([timeout, closed.then(() => 'closed' as const)]);
  } finally {
    clearTimeout(timer);
  }
}

export interface FakeProviderOptions {
  readonly models?: readonly FakeProviderModel[];
  readonly requiredAuthorization?: string | null;
  readonly modelsMode?: 'ok' | 'auth' | 'fail';
  readonly slowMs?: number;
}

/**
 * Loopback OpenAI-compatible provider endpoint with deterministic models, replies and failures.
 * Chat text prefixes drive behavior: `Hold:` holds until release/abort, `Slow:` delays past a
 * configured provider timeout, `FailOnce:` returns HTTP 500 once, `AuthFail:` returns HTTP 401.
 */
export class FakeProviderServer {
  readonly models: readonly FakeProviderModel[];
  readonly modelsRequests: { authorization: string | null; status: number | null }[] = [];
  readonly chatRequests: FakeProviderChatRequest[] = [];
  readonly abortedChatRequests: FakeProviderChatRequest[] = [];
  requiredAuthorization: string | null;
  modelsMode: 'ok' | 'auth' | 'fail';
  holdModels = false;
  slowMs: number;
  streamPlan: FakeStreamPlan | null = null;
  reply: (request: FakeProviderChatRequest) => string = (request) =>
    `Reply to: ${lastUserMessage(request.messages)}`;
  baseUrl = '';
  private readonly failedOnce = new Set<string>();
  private modelsGate: Deferred | null = null;
  private readonly chatGates: Deferred[] = [];
  private readonly streamGates = new Map<number, Map<number, Deferred>>();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  constructor(options: FakeProviderOptions = {}) {
    this.models = options.models ?? [
      { id: 'alpha', label: 'Alpha Model' },
      { id: 'beta', label: 'Beta Model' },
    ];
    this.requiredAuthorization = options.requiredAuthorization ?? null;
    this.modelsMode = options.modelsMode ?? 'ok';
    this.slowMs = options.slowMs ?? 5_000;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Fake provider did not bind a loopback port');
    }
    this.baseUrl = `http://127.0.0.1:${address.port}/v1`;
    return this;
  }

  releaseModels(): void {
    this.holdModels = false;
    const gate = this.modelsGate;
    this.modelsGate = null;
    gate?.resolve();
  }

  releaseHeldChats(): void {
    for (const gate of this.chatGates.splice(0)) gate.resolve();
  }

  /** Releases one held streaming step for a chat request (chunk index or ending index). */
  releaseStreamStep(requestIndex: number, step: number): void {
    this.streamGate(requestIndex, step).resolve();
  }

  private streamGate(requestIndex: number, step: number): Deferred {
    let byStep = this.streamGates.get(requestIndex);
    if (byStep === undefined) {
      byStep = new Map();
      this.streamGates.set(requestIndex, byStep);
    }
    let gate = byStep.get(step);
    if (gate === undefined) {
      gate = createDeferred();
      byStep.set(step, gate);
    }
    return gate;
  }

  chatRequestsFor(text: string): readonly FakeProviderChatRequest[] {
    return this.chatRequests.filter((request) => lastUserMessage(request.messages) === text);
  }

  async waitForChatRequests(count: number): Promise<void> {
    await expect
      .poll(() => this.chatRequests.length, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(count);
  }

  async waitForAbortedChat(count: number): Promise<void> {
    await expect
      .poll(() => this.abortedChatRequests.length, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(count);
  }

  async close(): Promise<void> {
    this.releaseModels();
    this.releaseHeldChats();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private authorized(req: IncomingMessage): boolean {
    if (this.requiredAuthorization === null) return true;
    return req.headers.authorization === this.requiredAuthorization;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    if (req.method === 'GET' && (url === '/v1/models' || url.startsWith('/v1/models?'))) {
      await this.handleModels(req, res);
      return;
    }
    if (
      req.method === 'POST' &&
      (url === '/v1/chat/completions' || url.startsWith('/v1/chat/completions?'))
    ) {
      await this.handleChat(req, res);
      return;
    }
    jsonResponse(res, 404, { error: 'not found' });
  }

  private async handleModels(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const record = {
      authorization: req.headers.authorization ?? null,
      status: null as number | null,
    };
    this.modelsRequests.push(record);
    let responded = false;
    const onClose = () => {
      if (!responded) {
        record.status = -1;
        this.modelsGate?.resolve();
      }
    };
    res.on('close', onClose);
    const finish = (status: number, body: unknown) => {
      if (responded || res.destroyed) return;
      responded = true;
      record.status = status;
      jsonResponse(res, status, body);
    };
    if (this.holdModels) {
      const gate = this.modelsGate ?? (this.modelsGate = createDeferred());
      await gate.promise;
      if (res.destroyed) return;
    }
    if (!this.authorized(req) || this.modelsMode === 'auth') {
      finish(401, { error: FAKE_PROVIDER_RAW_BODY });
      return;
    }
    if (this.modelsMode === 'fail') {
      finish(500, { error: FAKE_PROVIDER_RAW_BODY });
      return;
    }
    finish(200, {
      data: this.models.map((model) => ({
        id: model.id,
        ...(model.label !== undefined ? { name: model.label } : {}),
      })),
    });
  }

  private async handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const parsed = parseChatBody(raw);
    if (parsed === null) {
      jsonResponse(res, 400, { error: 'invalid json' });
      return;
    }
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages.filter(isWireMessage).map((entry) => ({
          role: entry.role,
          content: entry.content,
        }))
      : [];
    const record: FakeProviderChatRequest = {
      index: this.chatRequests.length + 1,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      messages,
      authorization: req.headers.authorization ?? null,
      stream: parsed.stream === true,
      aborted: false,
    };
    this.chatRequests.push(record);
    let responded = false;
    const closed = Promise.withResolvers<void>();
    const onClose = () => {
      closed.resolve();
      if (!responded) {
        record.aborted = true;
        this.abortedChatRequests.push(record);
      }
    };
    res.on('close', onClose);
    const finish = (status: number, body: unknown) => {
      if (responded || res.destroyed || record.aborted) return;
      responded = true;
      jsonResponse(res, status, body);
    };
    const content = lastUserMessage(messages);
    const preflight = await this.preflightChat(req, record, content, closed.promise);
    if (preflight === 'aborted') return;
    if (preflight !== null) {
      finish(preflight.status, preflight.body);
      return;
    }
    const script = record.stream && this.streamPlan !== null ? this.streamPlan(record) : null;
    if (script !== null) {
      await this.handleStream(res, record, script, closed.promise, () => {
        responded = true;
      });
      return;
    }
    const reply = this.reply(record);
    finish(200, {
      id: `fake-completion-${record.index}`,
      model: record.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: reply },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
  }

  private async preflightChat(
    req: IncomingMessage,
    record: FakeProviderChatRequest,
    content: string,
    closed: Promise<void>,
  ): Promise<{ readonly status: number; readonly body: unknown } | 'aborted' | null> {
    if (content.startsWith('Hold:')) {
      const gate = createDeferred();
      this.chatGates.push(gate);
      await Promise.race([gate.promise, closed]);
      if (record.aborted) return 'aborted';
    }
    if (content.startsWith('Slow:')) {
      const outcome = await waitEither(this.slowMs, closed);
      if (outcome === 'closed' || record.aborted) return 'aborted';
    }
    if (!this.authorized(req) || content.startsWith('AuthFail:')) {
      return { status: 401, body: { error: FAKE_PROVIDER_RAW_BODY } };
    }
    if (content.startsWith('FailOnce:') && !this.failedOnce.has(content)) {
      this.failedOnce.add(content);
      return { status: 401, body: { error: FAKE_PROVIDER_RAW_BODY } };
    }
    return null;
  }

  private async handleStream(
    res: ServerResponse,
    record: FakeProviderChatRequest,
    script: FakeStreamScript,
    closed: Promise<void>,
    markCompleted: () => void,
  ): Promise<void> {
    const hold = script.hold === true;
    const ending = script.ending ?? 'done';
    const intervalMs = script.intervalMs ?? 0;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const sendData = (payload: unknown): void => {
      if (res.destroyed || res.writableEnded) return;
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.write(`data: ${data}\n\n`);
    };
    const sendDelta = (delta: Record<string, unknown>): void => {
      sendData({
        id: `fake-completion-${record.index}`,
        object: 'chat.completion.chunk',
        model: record.model,
        choices: [{ index: 0, delta, finish_reason: null }],
      });
    };
    const pause = async (ms: number): Promise<boolean> => {
      if (ms <= 0) return true;
      const outcome = await waitEither(ms, closed);
      return outcome !== 'closed' && !record.aborted && !res.destroyed;
    };
    const waitForStep = async (step: number): Promise<boolean> => {
      if (!hold) return true;
      const gate = this.streamGate(record.index, step);
      const outcome = await Promise.race([
        gate.promise.then(() => 'released' as const),
        closed.then(() => 'closed' as const),
      ]);
      return outcome === 'released' && !record.aborted && !res.destroyed;
    };
    for (let index = 0; index < script.chunks.length; index += 1) {
      if (!(await waitForStep(index))) return;
      if (index > 0 && !(await pause(intervalMs))) return;
      const chunk = script.chunks[index];
      if (chunk === undefined) continue;
      const delta: Record<string, unknown> = {};
      if (chunk.reasoning_content !== undefined) {
        delta.reasoning_content = chunk.reasoning_content;
      }
      if (chunk.content !== undefined) delta.content = chunk.content;
      sendDelta(delta);
    }
    if (ending === 'hold') {
      await closed;
      return;
    }
    if (!(await waitForStep(script.chunks.length))) return;
    markCompleted();
    if (ending === 'fail') {
      res.end();
      return;
    }
    sendDelta({});
    sendData({
      id: `fake-completion-${record.index}`,
      object: 'chat.completion.chunk',
      model: record.model,
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
    sendData('[DONE]');
    res.end();
  }
}

function isWireMessage(
  value: unknown,
): value is { readonly role: string; readonly content: string } {
  if (typeof value !== 'object' || value === null) return false;
  if (!('role' in value) || !('content' in value)) return false;
  return typeof value.role === 'string' && typeof value.content === 'string';
}

export function lastUserMessage(
  messages: readonly { readonly role: string; readonly content: string }[],
): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return message.content;
  }
  return '';
}

export interface FakeOmpOptions {
  readonly models?: readonly {
    readonly provider: string;
    readonly id: string;
    readonly label?: string;
    readonly selector?: string;
    readonly contextWindow?: number;
  }[];
}

export interface FakeOmp {
  readonly path: string;
  dispose(): Promise<void>;
}

/** Creates an executable fake `omp` script supporting version, model listing and no-tools chat. */
export async function createFakeOmp(options: FakeOmpOptions = {}): Promise<FakeOmp> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-fake-omp-'));
  const scriptPath = join(dir, 'fake-omp.mjs');
  const models = options.models ?? [
    {
      provider: 'fake',
      id: 'model-one',
      selector: 'fake/model-one',
      label: 'Fake Model One',
      contextWindow: 8192,
    },
    {
      provider: 'fake',
      id: 'model-two',
      selector: 'fake/model-two',
      label: 'Fake Model Two',
    },
  ];
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
const models = ${JSON.stringify(models)};
if (args.includes('--version')) {
  process.stdout.write('omp/19.8.14\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write(JSON.stringify({ models }) + '\\n');
  process.exit(0);
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const line = buffer.split('\\n').find((entry) => entry.trim().length > 0);
  if (!line) return;
  let prompt = line;
  try {
    const parsed = JSON.parse(line);
    prompt = parsed.message ?? parsed.content ?? line;
  } catch {
    prompt = line;
  }
  const text = 'OMP fake reply: ' + prompt;
  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'prompt_result', id: 'ophinion-prompt-1', status: 'ok' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] }) + '\\n', () => process.exit(0));
});
`;
  await writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  await chmod(scriptPath, 0o755);
  return {
    path: scriptPath,
    dispose: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

interface DaemonWireFrame {
  readonly type?: unknown;
  readonly payload?: Record<string, unknown>;
}

export interface DaemonSettingsClient {
  request(action: string, args: unknown): Promise<{ result?: unknown; error?: unknown }>;
  close(): void;
}

let daemonHelperClientCounter = 0;

export async function openDaemonSettingsClient(
  daemon: DaemonHandle,
): Promise<DaemonSettingsClient> {
  const url = daemon.endpoint.endsWith('/') ? daemon.endpoint : `${daemon.endpoint}/`;
  const socket = new globalThis.WebSocket(url);
  const pending = new Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  const welcome = Promise.withResolvers<void>();
  let requestCounter = 0;
  const timer = setTimeout(() => {
    welcome.reject(new Error('daemon settings helper handshake timed out'));
  }, 10_000);
  socket.addEventListener('error', () => {
    welcome.reject(new Error('daemon settings helper websocket error'));
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const frame = parsed as DaemonWireFrame;
    if (frame.type === 'runtime.welcome') {
      clearTimeout(timer);
      welcome.resolve();
      return;
    }
    if (frame.type === 'runtime.error') {
      const error = frame.payload?.error;
      let message = 'daemon helper handshake refused';
      if (typeof error === 'object' && error !== null && 'message' in error) {
        message = String(error.message);
      }
      clearTimeout(timer);
      welcome.reject(new Error(message));
      return;
    }
    if (frame.type === 'llm.settings.response') {
      const payload = frame.payload;
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : null;
      if (requestId === null) return;
      const waiter = pending.get(requestId);
      if (waiter === undefined) return;
      pending.delete(requestId);
      waiter.resolve(payload ?? {});
    }
  });
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      socket.removeEventListener('error', onError);
      resolve();
    };
    const onError = () => {
      clearTimeout(timer);
      reject(new Error('daemon settings helper websocket failed to open'));
    };
    socket.addEventListener('open', onOpen, { once: true });
    socket.addEventListener('error', onError, { once: true });
  });
  socket.send(
    JSON.stringify({
      type: 'runtime.hello',
      requestId: 'llm-helper-hello',
      clientId: `llm-browser-helper-${++daemonHelperClientCounter}`,
      token: daemon.token,
      protocolVersion: 2,
    }),
  );
  await welcome.promise;
  return {
    request(action, args) {
      requestCounter += 1;
      const requestId = `llm-helper-${requestCounter}`;
      const response = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`daemon settings helper timed out for ${action}`));
        }, 15_000);
        pending.set(requestId, {
          resolve: (value) => {
            clearTimeout(timeout);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timeout);
            reject(error);
          },
        });
      });
      socket.send(JSON.stringify({ type: 'llm.settings.request', requestId, action, args }));
      return response.then((payload) => ({
        ...(payload.result !== undefined ? { result: payload.result } : {}),
        ...(payload.error !== undefined ? { error: payload.error } : {}),
      }));
    },
    close() {
      try {
        socket.close();
      } catch {
        // Socket already closing.
      }
    },
  };
}

export async function daemonSettingsRequest(
  daemon: DaemonHandle,
  action: string,
  args: unknown,
): Promise<{ result?: unknown; error?: unknown }> {
  const client = await openDaemonSettingsClient(daemon);
  try {
    return await client.request(action, args);
  } finally {
    client.close();
  }
}

export interface HttpProviderSetup {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly enabled?: boolean;
  readonly refresh?: boolean;
  readonly settings?: Readonly<Record<string, boolean | number | string>>;
}

/** Creates a provider configuration, its write-only secret, and optional catalog refresh. */
export async function configureHttpProvider(
  daemon: DaemonHandle,
  setup: HttpProviderSetup,
): Promise<void> {
  const config = {
    id: setup.id,
    type: 'openai-compatible',
    label: setup.label,
    enabled: setup.enabled ?? true,
    settings: {
      baseUrl: setup.baseUrl,
      model: setup.model,
      ...(setup.timeoutMs !== undefined ? { timeoutMs: setup.timeoutMs } : {}),
      ...(setup.settings ?? {}),
    },
    tools: { enabled: false, disabledTools: [] },
  };
  const saved = await daemonSettingsRequest(daemon, 'setProviderConfig', { config });
  if (saved.error !== null && saved.error !== undefined) {
    throw new Error(`setProviderConfig failed: ${JSON.stringify(saved.error)}`);
  }
  if (setup.apiKey !== undefined) {
    const secret = await daemonSettingsRequest(daemon, 'setSecret', {
      target: 'provider',
      id: setup.id,
      key: 'apiKey',
      value: setup.apiKey,
    });
    if (secret.error !== null && secret.error !== undefined) {
      throw new Error(`setSecret failed: ${JSON.stringify(secret.error)}`);
    }
  }
  if ((setup.enabled ?? true) && (setup.refresh ?? true)) {
    const refreshed = await daemonSettingsRequest(daemon, 'refreshCatalog', {
      configId: setup.id,
    });
    if (refreshed.error !== null && refreshed.error !== undefined) {
      throw new Error(`refreshCatalog failed: ${JSON.stringify(refreshed.error)}`);
    }
  }
}

export async function grantLocalChat(daemon: DaemonHandle): Promise<void> {
  const granted = await daemonSettingsRequest(daemon, 'setGrant', {
    target: 'caller',
    callerId: 'local',
    grants: ['llm.generate'],
  });
  if (granted.error !== null && granted.error !== undefined) {
    throw new Error(`setGrant failed: ${JSON.stringify(granted.error)}`);
  }
}

export interface ProvidersSyncRoute {
  waitForHold(): Promise<void>;
  release(): void;
}

/** Holds the first provider sync response so loading states can be asserted deterministically. */
export async function holdFirstProviderSync(page: Page): Promise<ProvidersSyncRoute> {
  const held: Array<{ send(message: string): void; message: string }> = [];
  const waiters: Array<() => void> = [];
  let released = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/?$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = message.toString();
      const frame = parseFrame(text);
      if (frame?.type === 'llm.providers.sync.response' && !released) {
        held.push({ send: (value) => ws.send(value), message: text });
        for (const notify of waiters.splice(0)) notify();
        return;
      }
      ws.send(text);
    });
  });
  return {
    async waitForHold() {
      if (held.length > 0) return;
      await new Promise<void>((resolve) => waiters.push(resolve));
    },
    release() {
      released = true;
      for (const entry of held.splice(0)) entry.send(entry.message);
    },
  };
}

export async function openModels(page: Page): Promise<void> {
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
}

export async function connectLlm(page: Page, endpoint: string, token: string): Promise<void> {
  const endpointField = page.getByRole('textbox', { name: 'Daemon endpoint' });
  await expect(endpointField).toBeVisible();
  await endpointField.fill(endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
}

export async function expectNoLeaks(
  page: Page,
  observation: NetworkObservation,
  values: readonly string[],
): Promise<void> {
  const body = await page.locator('body').innerText();
  const html = await page.content();
  const storage = await page.evaluate(() => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
    cookies: document.cookie,
  }));
  const serializedStorage = JSON.stringify(storage);
  const consoleText = observation.consoleMessages.join('\n');
  for (const value of values) {
    if (value.length === 0) continue;
    expect(page.url(), `url leaked ${value}`).not.toContain(value);
    expect(body, `body leaked ${value}`).not.toContain(value);
    expect(html, `html leaked ${value}`).not.toContain(value);
    expect(serializedStorage, `storage leaked ${value}`).not.toContain(value);
    expect(consoleText, `console leaked ${value}`).not.toContain(value);
  }
}

export async function expectNoLeaksInDaemonLog(
  dataDir: string,
  values: readonly string[],
): Promise<void> {
  const log = await readDaemonLog(dataDir);
  for (const value of values) {
    if (value.length === 0) continue;
    expect(log, `daemon log leaked ${value}`).not.toContain(value);
  }
}

export const test = base.extend<{
  daemon: DaemonHandle;
  provider: FakeProviderServer;
}>({
  // Playwright requires fixture callbacks to destructure their dependencies.
  // eslint-disable-next-line no-empty-pattern
  daemon: async ({}, use) => {
    const daemon = await startIsolatedDaemon();
    try {
      await use(daemon);
    } finally {
      await daemon.dispose();
    }
  },
  // eslint-disable-next-line no-empty-pattern
  provider: async ({}, use) => {
    const provider = await new FakeProviderServer().start();
    try {
      await use(provider);
    } finally {
      await provider.close();
    }
  },
});

export interface LlmWireRoute {
  waitForWelcome(count: number): Promise<void>;
  waitForServerMessage(type: string, count: number): Promise<void>;
  waitForClientMessage(type: string, count: number): Promise<void>;
  serverMessageCount(type: string): number;
  clientMessageCount(type: string): number;
}

/** Observes the real daemon WebSocket so tests can wait for welcome/reconnect/sync frames. */
export async function routeLlmWire(page: Page): Promise<LlmWireRoute> {
  let welcomes = 0;
  const serverCounts = new Map<string, number>();
  const clientCounts = new Map<string, number>();
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/?$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const frame = parseFrame(message.toString());
      if (typeof frame?.type === 'string') {
        clientCounts.set(frame.type, (clientCounts.get(frame.type) ?? 0) + 1);
      }
      server.send(message);
      notify();
    });
    server.onMessage((message) => {
      const text = message.toString();
      const frame = parseFrame(text);
      if (frame?.type === 'runtime.welcome') welcomes += 1;
      if (typeof frame?.type === 'string') {
        serverCounts.set(frame.type, (serverCounts.get(frame.type) ?? 0) + 1);
      }
      ws.send(text);
      notify();
    });
  });
  const waitFor = async (check: () => boolean): Promise<void> => {
    if (check()) return;
    await new Promise<void>((resolve) => {
      const waiter = () => {
        if (check()) resolve();
        else waiters.push(waiter);
      };
      waiters.push(waiter);
    });
  };
  return {
    waitForWelcome: (count) => waitFor(() => welcomes >= count),
    waitForServerMessage: (type, count) => waitFor(() => (serverCounts.get(type) ?? 0) >= count),
    waitForClientMessage: (type, count) => waitFor(() => (clientCounts.get(type) ?? 0) >= count),
    serverMessageCount: (type) => serverCounts.get(type) ?? 0,
    clientMessageCount: (type) => clientCounts.get(type) ?? 0,
  };
}

export async function expectNoExternalOrSecretLeaks(
  page: Page,
  observation: NetworkObservation,
  daemon: DaemonHandle,
  values: readonly string[] = [FAKE_PROVIDER_SECRET],
): Promise<void> {
  observation.expectNoExternal(['http://localhost:4189'], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  await expectNoLeaks(page, observation, values);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, ...values]);
}
