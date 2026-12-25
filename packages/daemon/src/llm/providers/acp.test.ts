import { describe, expect, test } from 'vitest';
import type {
  HarnessCanonicalEvent,
  HarnessChild,
  HarnessReadable,
  HarnessRunTask,
  HarnessWritable,
  ProcessPort,
  ProcessSpawnOptions,
} from './harness-process.js';
import { HarnessInvocationError, isRecord } from './harness-process.js';
import { createAcpAdapter } from './acp.js';

class FakeWritable implements HarnessWritable {
  readonly writes: string[] = [];
  ended = false;
  onWrite: ((text: string) => void) | undefined;
  write(chunk: string | Uint8Array): boolean {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    this.writes.push(text);
    this.onWrite?.(text);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  onError(): () => void {
    return () => undefined;
  }
}

class FakeReadable implements HarnessReadable {
  readonly #listeners = new Set<(chunk: string | Uint8Array) => void>();
  onData(listener: (chunk: string | Uint8Array) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  emit(chunk: string | Uint8Array): void {
    for (const listener of [...this.#listeners]) listener(chunk);
  }
}

class FakeChild implements HarnessChild {
  pid: number;
  readonly stdin = new FakeWritable();
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  exited = false;
  readonly #exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  constructor(pid: number) {
    this.pid = pid;
  }
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }
  onError(): () => void {
    return () => undefined;
  }
  kill(): boolean {
    return true;
  }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener(code, signal);
  }
}

interface SpawnRecord {
  command: string;
  args: string[];
  options: ProcessSpawnOptions;
  child: FakeChild;
}

class FakePort implements ProcessPort {
  platform: NodeJS.Platform = 'linux';
  readonly spawns: SpawnRecord[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  onSpawn: ((record: SpawnRecord) => void) | undefined;
  #nextPid = 6000;
  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): HarnessChild {
    const child = new FakeChild(this.#nextPid);
    this.#nextPid += 1;
    const record: SpawnRecord = { command, args: [...args], options, child };
    this.spawns.push(record);
    this.onSpawn?.(record);
    return child;
  }
  kill(pid: number, signal: NodeJS.Signals | 0): boolean {
    this.kills.push({ pid, signal });
    const child = this.spawns.find((record) => record.child.pid === Math.abs(pid))?.child;
    if (!child || child.exited) return false;
    child.exit(null, signal === 0 ? null : (signal as NodeJS.Signals));
    return true;
  }
}

interface PeerOptions {
  mcpSupport?: boolean;
  requirePermission?: boolean;
  stopReason?: string;
  usage?: Record<string, unknown>;
  malformedInitialize?: boolean;
  invalidJson?: boolean;
  rpcErrorMethod?: string;
  rpcErrorMessage?: string;
  unknownServerRequest?: boolean;
  hangOnPrompt?: boolean;
  token?: string;
  emitToolEvents?: boolean;
  onPrompt?: () => void;
}

class FakeAcpPeer {
  readonly methods: { method: string; params: unknown }[] = [];
  readonly notifications: { method: string; params: unknown }[] = [];
  readonly permissionResponses: Record<string, unknown>[] = [];
  readonly serverRequestErrors: Record<string, unknown>[] = [];
  readonly #child: FakeChild;
  readonly #options: PeerOptions;
  #promptRequestId: number | string | null = null;
  #promptResponded = false;
  cancelled = false;

  constructor(child: FakeChild, options: PeerOptions) {
    this.#child = child;
    this.#options = options;
    child.stdin.onWrite = (text) => this.#receive(text);
  }

  #send(value: unknown): void {
    this.#child.stdout.emit(`${JSON.stringify(value)}\n`);
  }

  #receive(text: string): void {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const message = JSON.parse(trimmed) as unknown;
      if (isRecord(message)) this.#handle(message);
    }
  }

  #handle(message: Record<string, unknown>): void {
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string') {
        this.#handleRequest(message.id, message.method, message.params);
      } else {
        this.notifications.push({ method: message.method, params: message.params });
        if (message.method === 'session/cancel') this.cancelled = true;
      }
      return;
    }
    if (message.id === 900) {
      this.serverRequestErrors.push(message);
      this.#respondPrompt();
      return;
    }
    if (message.id === 101) {
      this.permissionResponses.push(message);
      this.#respondPrompt();
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- fake ACP peer request dispatch
  #handleRequest(id: number | string, method: string, params: unknown): void {
    this.methods.push({ method, params });
    if (this.#options.rpcErrorMethod === method) {
      this.#send({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: this.#options.rpcErrorMessage ?? 'Agent failed' },
      });
      return;
    }
    if (method === 'initialize') {
      if (this.#options.invalidJson) {
        this.#child.stdout.emit('{not valid json\n');
        return;
      }
      if (this.#options.malformedInitialize) {
        this.#send({ jsonrpc: '2.0', id });
        return;
      }
      this.#send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities:
            this.#options.mcpSupport === false ? {} : { mcpCapabilities: { http: true } },
        },
      });
      return;
    }
    if (method === 'session/new') {
      this.#send({ jsonrpc: '2.0', id, result: { sessionId: 'sess-1' } });
      return;
    }
    if (method === 'session/prompt') {
      this.#promptRequestId = id;
      this.#options.onPrompt?.();
      if (this.#options.hangOnPrompt) return;
      if (this.#options.emitToolEvents !== false) {
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'ACP thought' },
          },
        });
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ACP output' },
          },
        });
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'mcp__docs__search',
            kind: 'other',
            rawInput: { query: 'x', token: this.#options.token ?? 'token' },
          },
        });
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
          },
        });
      }
      if (this.#options.unknownServerRequest) {
        this.#send({ jsonrpc: '2.0', id: 900, method: 'workspace/readFile', params: {} });
        return;
      }
      if (this.#options.requirePermission) {
        this.#send({
          jsonrpc: '2.0',
          id: 101,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-1',
            toolCall: {
              toolCallId: 'call-1',
              title: 'mcp__docs__search',
              kind: 'other',
              rawInput: { query: 'x', token: this.#options.token ?? 'token' },
            },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
        return;
      }
      this.#respondPrompt();
    }
  }

  #respondPrompt(): void {
    if (this.#promptResponded || this.#promptRequestId === null) return;
    this.#promptResponded = true;
    this.#send({
      jsonrpc: '2.0',
      id: this.#promptRequestId,
      result: {
        stopReason: this.#options.stopReason ?? 'end_turn',
        ...(this.#options.usage !== undefined ? { usage: this.#options.usage } : {}),
      },
    });
  }
}

function makeAcpPort(options: PeerOptions = {}): {
  port: FakePort;
  peer: () => FakeAcpPeer | null;
} {
  const port = new FakePort();
  let peer: FakeAcpPeer | null = null;
  port.onSpawn = (record) => {
    peer = new FakeAcpPeer(record.child, options);
  };
  return { port, peer: () => peer };
}

const baseTask: HarnessRunTask = {
  prompt: 'Run the ACP task',
  cwd: '/workspace',
  tier: 'workspace',
  network: true,
  preapproved: [
    { kind: 'tool', name: 'web_search' },
    { kind: 'mcp', server: 'docs', tool: 'search' },
  ],
  mcpEndpoint: {
    url: 'http://127.0.0.1:4555/mcp',
    token: 'mcp-token-acp',
    serverName: 'ophinion',
  },
  timeoutMs: 1_000,
};

describe('acp adapter', () => {
  test('maps host consent, builds a token-free invocation and probes executables', async () => {
    const adapter = createAcpAdapter({ command: 'acp-test', hostConsent: false });
    expect(adapter.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
    expect(() => adapter.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
      HarnessInvocationError,
    );
    const invocation = adapter.buildInvocation(baseTask);
    expect(invocation.command).toBe('acp-test');
    expect(invocation.args.join(' ')).not.toContain('mcp-token-acp');
    expect(invocation.args).not.toContain('Run the ACP task');
    expect(JSON.stringify(invocation.envOverrides ?? {})).not.toContain('mcp-token-acp');
    expect(invocation.stdin).toBeNull();
    expect(adapter.capabilities().structuredOutput).toBe(false);
    expect(adapter.capabilities().streaming).toBe(true);
    expect(adapter.capabilities().reasoningStream).toBe(true);

    const readyPort = new FakePort();
    readyPort.onSpawn = (record) => {
      queueMicrotask(() => {
        record.child.stdout.emit('0.3.0\n');
        record.child.exit(0, null);
      });
    };
    const ready = await adapter.probe({ port: readyPort });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('0.3.0');
    expect(ready.capabilities.coreMcpTools).toBe(true);

    const oldPort = new FakePort();
    oldPort.onSpawn = (record) => {
      queueMicrotask(() => {
        record.child.stdout.emit('0.0.1\n');
        record.child.exit(0, null);
      });
    };
    const old = await adapter.probe({ port: oldPort });
    expect(old.capabilities.coreMcpTools).toBe(false);

    const missingPort = new FakePort();
    missingPort.onSpawn = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    const missing = await adapter.probe({ port: missingPort });
    expect(missing.status.state).toBe('not_installed');
  });

  test('performs handshake, session/new with MCP endpoint, prompt and tool events', async () => {
    const { port, peer } = makeAcpPort({
      requirePermission: true,
      usage: { input_tokens: 5, output_tokens: 4 },
      token: 'mcp-token-acp',
    });
    const reported: unknown[] = [];
    const result = await createAcpAdapter().run(baseTask, {
      port,
      reporter: (error, context) => reported.push({ error, context }),
      permissionHandler: async () => ({ decision: 'allow' }),
    });
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.final?.text).toBe('ACP output');
    expect(result.usage).toEqual({
      inputTokens: 5,
      outputTokens: 4,
      totalTokens: 9,
      costUsd: null,
      costKnown: false,
    });
    expect(result.toolCallCount).toBe(1);
    const events: HarnessCanonicalEvent[] = result.events;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'reasoning', delta: 'ACP thought' }),
        expect.objectContaining({ type: 'output', delta: 'ACP output' }),
        expect.objectContaining({
          type: 'tool_call_started',
          callId: 'call-1',
          name: 'mcp__docs__search',
          source: { kind: 'mcp', serverId: 'docs' },
          category: 'mcp',
        }),
        expect.objectContaining({
          type: 'tool_call_finished',
          callId: 'call-1',
          status: 'succeeded',
        }),
        expect.objectContaining({
          type: 'permission_requested',
          tool: { kind: 'mcp', server: 'docs', tool: 'search' },
          source: 'mcp',
        }),
        expect.objectContaining({
          type: 'permission_resolved',
          decision: 'allow',
        }),
        expect.objectContaining({ type: 'final', text: 'ACP output' }),
      ]),
    );
    const fakePeer = peer();
    expect(fakePeer).not.toBeNull();
    expect(fakePeer!.methods.map((entry) => entry.method)).toEqual([
      'initialize',
      'session/new',
      'session/prompt',
    ]);
    const sessionNew = fakePeer!.methods.find((entry) => entry.method === 'session/new');
    const sessionParams = isRecord(sessionNew?.params) ? sessionNew.params : {};
    expect(sessionParams.cwd).toBe('/workspace');
    expect(sessionParams.mcpServers).toEqual([
      {
        name: 'ophinion',
        type: 'http',
        url: 'http://127.0.0.1:4555/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer mcp-token-acp' }],
      },
    ]);
    const prompt = fakePeer!.methods.find((entry) => entry.method === 'session/prompt');
    const promptParams = isRecord(prompt?.params) ? prompt.params : {};
    expect(promptParams.prompt).toEqual([{ type: 'text', text: 'Run the ACP task' }]);
    expect(fakePeer!.permissionResponses).toHaveLength(1);
    expect(fakePeer!.permissionResponses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 101,
      result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    });
    expect(port.spawns[0]!.args.join(' ')).not.toContain('mcp-token-acp');
    expect(JSON.stringify(result)).not.toContain('mcp-token-acp');
    expect(JSON.stringify(reported)).not.toContain('mcp-token-acp');
    expect(result.cleanup.gracefulKillSent).toBe(true);
    expect(result.cleanup.errors).toEqual([]);
    expect(port.kills[0]).toEqual({
      pid: -port.spawns[0]!.child.pid,
      signal: 'SIGTERM',
    });
  });

  test('denies permissions with a non-blank message and selects the reject option', async () => {
    const { port, peer } = makeAcpPort({ requirePermission: true, emitToolEvents: false });
    const denied = await createAcpAdapter().run(baseTask, {
      port,
      permissionHandler: async () => ({ decision: 'deny', message: '' }),
    });
    expect(denied.ok).toBe(true);
    expect(denied.final?.text).toBe('');
    expect(peer()!.permissionResponses[0]).toMatchObject({
      id: 101,
      result: { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    });
    const resolved = denied.events.find((event) => event.type === 'permission_resolved');
    expect(resolved?.type === 'permission_resolved' && resolved.decision).toBe('deny');
    expect(
      resolved?.type === 'permission_resolved' && resolved.message?.trim().length,
    ).toBeGreaterThan(0);

    const noHandlerPort = makeAcpPort({ requirePermission: true, emitToolEvents: false });
    const noHandler = await createAcpAdapter().run(baseTask, { port: noHandlerPort.port });
    expect(noHandler.ok).toBe(true);
    expect(noHandlerPort.peer()!.permissionResponses[0]).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'reject-once' } },
    });
    const noHandlerResolved = noHandler.events.find(
      (event) => event.type === 'permission_resolved',
    );
    expect(
      noHandlerResolved?.type === 'permission_resolved' && noHandlerResolved.message?.trim().length,
    ).toBeGreaterThan(0);
  });

  test('rejects unknown server methods with a bounded error and maps stop reasons', async () => {
    const unknownPort = makeAcpPort({ unknownServerRequest: true, emitToolEvents: false });
    const unknown = await createAcpAdapter().run(baseTask, { port: unknownPort.port });
    expect(unknown.ok).toBe(true);
    const peer = unknownPort.peer()!;
    expect(peer.serverRequestErrors).toHaveLength(1);
    expect(peer.serverRequestErrors[0]).toMatchObject({
      id: 900,
      error: { code: -32601 },
    });
    const firstError = peer.serverRequestErrors[0];
    const errorRecord = firstError && isRecord(firstError.error) ? firstError.error : undefined;
    const errorMessage = errorRecord?.message;
    expect(typeof errorMessage).toBe('string');
    expect(String(errorMessage).trim().length).toBeGreaterThan(0);

    for (const [stopReason, expectedCode] of [
      ['cancelled', 'llm_cancelled'],
      ['max_tokens', 'llm_budget_exhausted'],
      ['refusal', 'permission_denied'],
    ] as const) {
      const stopPort = makeAcpPort({
        stopReason,
        emitToolEvents: false,
        mcpSupport: true,
      });
      const result = await createAcpAdapter().run(
        { ...baseTask, mcpEndpoint: undefined },
        { port: stopPort.port },
      );
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(expectedCode);
    }
  });

  test('fails explicitly when the agent does not support MCP servers', async () => {
    const { port, peer } = makeAcpPort({ mcpSupport: false });
    const result = await createAcpAdapter().run(baseTask, { port });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('unsupported');
    expect(peer()!.methods.map((entry) => entry.method)).toEqual(['initialize']);
    expect(port.kills.length).toBeGreaterThan(0);
  });

  test('handles malformed protocol, JSON-RPC errors and cancellation', async () => {
    const malformed = await createAcpAdapter().run(baseTask, {
      port: makeAcpPort({ malformedInitialize: true }).port,
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.error?.code).toBe('provider_protocol_error');

    const invalidJson = await createAcpAdapter().run(baseTask, {
      port: makeAcpPort({ invalidJson: true }).port,
    });
    expect(invalidJson.error?.code).toBe('provider_protocol_error');

    const rpcFailure = await createAcpAdapter().run(baseTask, {
      port: makeAcpPort({
        rpcErrorMethod: 'initialize',
        rpcErrorMessage: 'Unauthorized: login required',
      }).port,
    });
    expect(rpcFailure.ok).toBe(false);
    expect(rpcFailure.error?.code).toBe('llm_auth_failed');
    expect(rpcFailure.error?.retryable).toBe(false);

    const genericFailure = await createAcpAdapter().run(baseTask, {
      port: makeAcpPort({ rpcErrorMethod: 'initialize', rpcErrorMessage: 'Agent crashed' }).port,
    });
    expect(genericFailure.ok).toBe(false);
    expect(genericFailure.error?.code).toBe('llm_unavailable');

    const controller = new AbortController();
    const cancelRun = makeAcpPort({
      hangOnPrompt: true,
      onPrompt: () => controller.abort(),
    });
    const cancelled = await createAcpAdapter().run(
      { ...baseTask, signal: controller.signal },
      { port: cancelRun.port },
    );
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.error?.code).toBe('llm_cancelled');
    expect(cancelRun.peer()!.cancelled).toBe(true);
    expect(cancelRun.port.kills.length).toBeGreaterThan(0);
  });
});
