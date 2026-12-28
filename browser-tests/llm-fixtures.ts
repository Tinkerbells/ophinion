// Deterministic local fake HTTP provider and fake harness for LLM acceptance browser tests.
// No external model/provider requests: the browser talks only to the exported app origin and the
// isolated loopback daemon, while the daemon talks to this loopback fake provider.

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test as base, expect, type Page } from '@playwright/test';

import {
  RUNTIME_PROTOCOL_VERSION,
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

export interface FakeProviderToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>> | string;
}

export interface FakeProviderToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}

export interface FakeProviderMessage {
  readonly role: string;
  readonly content: string;
  readonly toolCalls?: readonly FakeProviderToolCall[];
  readonly toolCallId?: string;
}

export interface FakeProviderChatRequest {
  readonly index: number;
  readonly model: string;
  readonly messages: readonly FakeProviderMessage[];
  readonly tools: readonly FakeProviderToolDefinition[];
  readonly authorization: string | null;
  readonly stream: boolean;
  aborted: boolean;
}

export interface FakeProviderResponse {
  readonly status?: number;
  readonly body?: unknown;
  readonly text?: string;
  readonly toolCalls?: readonly FakeProviderToolCall[];
}

export type FakeResponsePlan = (request: FakeProviderChatRequest) => FakeProviderResponse | null;

export interface FakeStreamChunk {
  readonly content?: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: readonly {
    index: number;
    id?: string;
    type?: 'function';
    function: { name?: string; arguments: string };
  }[];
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
  readonly tools?: unknown;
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
  responsePlan: FakeResponsePlan | null = null;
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

  /** Requests belonging to guided attempts that called tools during a continuation. */
  toolRequests(): readonly FakeProviderChatRequest[] {
    return this.chatRequests.filter((request) => request.tools.length > 0);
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
      ? parsed.messages
          .map((entry) => parseWireMessage(entry))
          .filter((entry): entry is FakeProviderMessage => entry !== null)
      : [];
    const record: FakeProviderChatRequest = {
      index: this.chatRequests.length + 1,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      messages,
      tools: parseToolDefinitions(parsed.tools),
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
    const planned = this.responsePlan?.(record) ?? null;
    if (planned !== null) {
      if (planned.status !== undefined && (planned.status < 200 || planned.status >= 300)) {
        finish(planned.status, planned.body ?? { error: FAKE_PROVIDER_RAW_BODY });
        return;
      }
      finish(200, completionResponse(record, planned));
      return;
    }
    const reply = this.reply(record);
    finish(200, completionResponse(record, { text: reply }));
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
    const sendDelta = (delta: FakeStreamChunk): void => {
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
      sendDelta(chunk);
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

function parseToolCall(value: unknown, index: number): FakeProviderToolCall | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const fn =
    typeof record.function === 'object' && record.function !== null
      ? (record.function as Record<string, unknown>)
      : null;
  if (fn === null || typeof fn.name !== 'string') return null;
  const args = fn.arguments;
  let parsedArgs: Readonly<Record<string, unknown>> | string = '{}';
  if (typeof args === 'string') parsedArgs = args;
  else if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    parsedArgs = args as Readonly<Record<string, unknown>>;
  }
  return {
    id: typeof record.id === 'string' && record.id.length > 0 ? record.id : `call_${index}`,
    name: fn.name,
    arguments: parsedArgs,
  };
}

function parseWireMessage(value: unknown): FakeProviderMessage | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.role !== 'string') return null;
  let content = '';
  if (typeof record.content === 'string') content = record.content;
  else if (Array.isArray(record.content)) {
    content = record.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null) {
          const entry = part as Record<string, unknown>;
          if (entry.type === 'text' && typeof entry.text === 'string') return entry.text;
        }
        return '';
      })
      .join('');
  } else if (record.content !== null && record.content !== undefined) return null;
  const toolCalls = Array.isArray(record.tool_calls)
    ? record.tool_calls
        .map((entry, index) => parseToolCall(entry, index))
        .filter((entry): entry is FakeProviderToolCall => entry !== null)
    : undefined;
  const toolCallId = typeof record.tool_call_id === 'string' ? record.tool_call_id : undefined;
  return {
    role: record.role,
    content,
    ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
  };
}

function parseToolDefinitions(value: unknown): FakeProviderToolDefinition[] {
  if (!Array.isArray(value)) return [];
  const tools: FakeProviderToolDefinition[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const fn =
      typeof record.function === 'object' && record.function !== null
        ? (record.function as Record<string, unknown>)
        : null;
    if (fn === null || typeof fn.name !== 'string') continue;
    tools.push({
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
    });
  }
  return tools;
}

function completionResponse(
  record: FakeProviderChatRequest,
  response: FakeProviderResponse,
): Record<string, unknown> {
  const toolCalls = (response.toolCalls ?? []).map((call) => ({
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments:
        typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
    },
  }));
  const text = response.text ?? '';
  const content = toolCalls.length > 0 && text.length === 0 ? null : text;
  return {
    id: `fake-completion-${record.index}`,
    model: record.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  };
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
if (args.includes('--help')) {
  process.stdout.write('Fake CLI: models, --no-tools\\n');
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
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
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

export interface DaemonClock {
  readonly env: Readonly<Record<string, string>>;
  setOffset(offsetMs: number): Promise<void>;
  dispose(): Promise<void>;
}

const CLOCK_PRELOAD = `const fs = require('node:fs');
const clockFile = process.env.OPHINION_TEST_CLOCK_FILE;
let lastOffset = 0;
function offsetMs() {
  if (!clockFile) return lastOffset;
  try {
    const parsed = JSON.parse(fs.readFileSync(clockFile, 'utf8'));
    const value = Number(parsed.offsetMs);
    if (Number.isFinite(value)) lastOffset = value;
  } catch {
    // Keep the last complete offset while a test writes the clock file.
  }
  return lastOffset;
}
const RealDate = Date;
class TestDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offsetMs());
    else super(...args);
  }
  static now() {
    return RealDate.now() + offsetMs();
  }
}
globalThis.Date = TestDate;
`;

/** Creates a test-only daemon preload that advances the process clock from a file. */
export async function createDaemonClock(): Promise<DaemonClock> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-tutor-clock-'));
  const filePath = join(dir, 'clock.json');
  const preloadPath = join(dir, 'clock-preload.cjs');
  await writeFile(filePath, JSON.stringify({ offsetMs: 0 }), 'utf8');
  await writeFile(preloadPath, CLOCK_PRELOAD, 'utf8');
  return {
    env: {
      OPHINION_TEST_CLOCK_FILE: filePath,
      NODE_OPTIONS: `--require ${preloadPath}`,
    },
    async setOffset(offsetMs) {
      const temporary = `${filePath}.tmp`;
      await writeFile(temporary, JSON.stringify({ offsetMs }), 'utf8');
      await rename(temporary, filePath);
    },
    async dispose() {
      await rm(dir, { recursive: true, force: true });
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
  readonly toolsEnabled?: boolean;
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
    tools: { enabled: setup.toolsEnabled ?? false, disabledTools: [] },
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

/** Explicit paid-review consent for one encoded model route; revoke with enabled: false. */
export async function setTutorConsent(
  daemon: DaemonHandle,
  modelId: string,
  enabled: boolean,
): Promise<void> {
  const result = await daemonSettingsRequest(daemon, 'setTutorAccess', { modelId, enabled });
  if (result.error !== null && result.error !== undefined) {
    throw new Error(`setTutorAccess failed: ${JSON.stringify(result.error)}`);
  }
}

const PLUGIN_FREE_RUNNER = (mainUrl: string): string =>
  `import { startDaemon } from ${JSON.stringify(mainUrl)};
const started = await startDaemon(process.env);
for (const plugin of started.runtime.pluginHost.getSnapshot().plugins) {
  await started.runtime.pluginHost.disable(plugin.id);
}
console.log('[ophinion/test-daemon] ' + started.address.url);
const shutdown = async () => {
  try { await started.stop(); } finally { process.exit(0); }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
await started.runtime.whenStopped();
`;

type DaemonChild = ChildProcessByStdio<null, Readable, Readable>;

async function spawnDaemonProcess(
  scriptPath: string,
  dataDir: string,
  token: string,
  port: number,
  extraEnv: Readonly<Record<string, string>>,
): Promise<{ child: DaemonChild; port: number }> {
  const {
    promise,
    resolve: resolveStart,
    reject: rejectStart,
  } = Promise.withResolvers<{
    child: DaemonChild;
    port: number;
  }>();
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...extraEnv,
      OPHINION_DATA_DIR: dataDir,
      OPHINION_DAEMON_TOKEN: token,
      OPHINION_DAEMON_HOST: '127.0.0.1',
      OPHINION_DAEMON_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let settled = false;
  const finish = (error?: Error, bound?: number) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error !== undefined || bound === undefined) {
      child.kill('SIGKILL');
      rejectStart(error ?? new Error(`plugin-free daemon did not report a port: ${output}`));
      return;
    }
    resolveStart({ child, port: bound });
  };
  const timer = setTimeout(
    () => finish(new Error(`plugin-free daemon did not start in time: ${output}`)),
    15_000,
  );
  const read = (chunk: Buffer) => {
    output += chunk.toString();
    const match = /\[ophinion\/test-daemon\] ws:\/\/127\.0\.0\.1:(\d+)/.exec(output);
    if (match !== null) finish(undefined, Number(match[1]));
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  child.once('error', (error) => finish(error));
  child.once('exit', (code) => {
    finish(new Error(`plugin-free daemon exited with ${code}: ${output}`));
  });
  return promise;
}

async function stopDaemonProcess(child: DaemonChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<void>();
  child.once('exit', () => resolveExit());
  child.kill('SIGTERM');
  const { promise: timedOut, resolve: resolveTimeout } = Promise.withResolvers<'timeout'>();
  setTimeout(() => resolveTimeout('timeout'), 5_000);
  if ((await Promise.race([exited, timedOut])) === 'timeout') {
    child.kill('SIGKILL');
    await exited;
  }
}

/**
 * Real daemon process with every registered plugin disabled after startup, including the bundled
 * tutor plugin. Used to verify provider-free and plugin-free manual learning through the browser.
 */
export async function startPluginFreeDaemon(
  options: { readonly env?: Readonly<Record<string, string>> } = {},
): Promise<DaemonHandle> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-plugin-free-'));
  const runnerDir = await mkdtemp(join(tmpdir(), 'ophinion-plugin-runner-'));
  const token = randomBytes(24).toString('base64url');
  const scriptPath = join(runnerDir, 'runner.mjs');
  const mainUrl = pathToFileURL(
    resolve(process.cwd(), 'packages/daemon/dist/runtime/main.js'),
  ).href;
  const extraEnv = options.env ?? {};
  await writeFile(scriptPath, PLUGIN_FREE_RUNNER(mainUrl), 'utf8');
  let running: { child: DaemonChild; port: number };
  try {
    running = await spawnDaemonProcess(scriptPath, dataDir, token, 0, extraEnv);
  } catch (error) {
    await rm(dataDir, { recursive: true, force: true });
    await rm(runnerDir, { recursive: true, force: true });
    throw error;
  }
  const stop = () => stopDaemonProcess(running.child);
  const restart = async () => {
    await stop();
    running = await spawnDaemonProcess(scriptPath, dataDir, token, running.port, extraEnv);
  };
  return {
    get endpoint() {
      return `ws://127.0.0.1:${running.port}`;
    },
    get port() {
      return running.port;
    },
    token,
    dataDir,
    stop,
    restart,
    dispose: async () => {
      await stop();
      await rm(dataDir, { recursive: true, force: true });
      await rm(runnerDir, { recursive: true, force: true });
    },
  };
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
