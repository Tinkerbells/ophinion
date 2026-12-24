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
import { HarnessInvocationError } from './harness-process.js';
import { createOmpAdapter } from './omp.js';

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
  #nextPid = 4000;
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

function emitLine(child: FakeChild, value: unknown): void {
  child.stdout.emit(`${JSON.stringify(value)}\n`);
}

const baseTask: HarnessRunTask = {
  prompt: 'Check my understanding',
  cwd: '/workspace',
  tier: 'workspace',
  network: true,
  preapproved: [
    { kind: 'tool', name: 'web_search' },
    { kind: 'mcp', server: 'docs', tool: 'search' },
  ],
  mcpEndpoint: {
    url: 'http://127.0.0.1:4555/mcp',
    token: 'mcp-token-omp',
    serverName: 'ophinion',
  },
  timeoutMs: 100,
};

describe('omp adapter', () => {
  test('maps rpc/headless modes, tier flags, preapprovals and env-only MCP attachment', () => {
    const rpc = createOmpAdapter({ command: 'omp-test', model: 'omp-model', hostConsent: true });
    const rpcInvocation = rpc.buildInvocation(baseTask);
    expect(rpcInvocation.args).toEqual(
      expect.arrayContaining([
        '--rpc',
        '--output-format',
        'jsonl',
        '--model',
        'omp-model',
        '--permission-mode',
        'workspace',
        '--network',
        '--allowed-tool',
        'web_search',
        'mcp__docs__search',
        'mcp__ophinion__web_search',
      ]),
    );
    expect(rpcInvocation.args.join(' ')).not.toContain('mcp-token-omp');
    expect(rpcInvocation.envOverrides).toMatchObject({
      OPHINION_MCP_URL: 'http://127.0.0.1:4555/mcp',
      OPHINION_MCP_TOKEN: 'mcp-token-omp',
      OPHINION_MCP_SERVER: 'ophinion',
    });
    expect(rpcInvocation.stdin).toContain('"type":"prompt"');
    expect(rpcInvocation.stdin).toContain('Check my understanding');
    expect(rpcInvocation.closeStdin).toBe(false);

    const headless = createOmpAdapter({ command: 'omp-test', mode: 'headless' });
    const headlessInvocation = headless.buildInvocation({ ...baseTask, network: false });
    expect(headlessInvocation.args).toEqual(
      expect.arrayContaining(['--headless', '--output-format', 'jsonl', '--no-network']),
    );
    expect(headlessInvocation.stdin).toBe('Check my understanding');
    expect(headlessInvocation.closeStdin).toBe(true);

    const noTools = headless.buildInvocation({ ...baseTask, tier: 'no_tools' });
    expect(noTools.args).toContain('--no-tools');
    expect(noTools.args).not.toContain('--allowed-tool');
    expect(noTools.envOverrides?.OPHINION_MCP_TOKEN).toBeUndefined();

    const host = rpc.buildInvocation({ ...baseTask, tier: 'host' });
    expect(host.args).toEqual(expect.arrayContaining(['--permission-mode', 'host']));

    const noConsent = createOmpAdapter();
    expect(noConsent.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
    expect(() => noConsent.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
      HarnessInvocationError,
    );
  });

  test('probes status/auth and gates MCP capability on version', async () => {
    const makePort = (version: string, authCode: number, authText: string): FakePort => {
      const port = new FakePort();
      port.onSpawn = (record) => {
        queueMicrotask(() => {
          if (record.args.includes('--version')) {
            record.child.stdout.emit(`${version}\n`);
            record.child.exit(0, null);
            return;
          }
          record.child.stdout.emit(`${authText}\n`);
          record.child.exit(authCode, null);
        });
      };
      return port;
    };
    const adapter = createOmpAdapter();
    const ready = await adapter.probe({ port: makePort('0.5.0', 0, 'Logged in') });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('0.5.0');
    expect(ready.capabilities.coreMcpTools).toBe(true);

    const old = await adapter.probe({ port: makePort('0.0.1', 0, 'Logged in') });
    expect(old.capabilities.coreMcpTools).toBe(false);

    const missingPort = new FakePort();
    missingPort.onSpawn = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    const missing = await adapter.probe({ port: missingPort });
    expect(missing.status.state).toBe('not_installed');

    const unauthenticated = await adapter.probe({
      port: makePort('0.5.0', 1, 'Not authenticated'),
    });
    expect(unauthenticated.status.state).toBe('unauthenticated');
  });

  test('runs rpc permission flow, writes permission response and maps tool/usage/final events', async () => {
    const port = new FakePort();
    const responses: unknown[] = [];
    port.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('permission_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'usage', inputTokens: 4, outputTokens: 6, costUsd: 0.02 });
          emitLine(record.child, { type: 'result', text: 'omp final answer' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'tool_start',
          id: 't1',
          name: 'mcp__docs__search',
          arguments: { query: 'x', token: 'mcp-token-omp' },
        });
        emitLine(record.child, {
          type: 'tool_end',
          id: 't1',
          status: 'succeeded',
          duration_ms: 12,
        });
        emitLine(record.child, {
          type: 'permission_request',
          id: 'perm-1',
          tool_name: 'mcp__docs__search',
          arguments: { query: 'x', token: 'mcp-token-omp' },
        });
      });
    };
    const result = await createOmpAdapter({ mode: 'rpc' }).run(baseTask, {
      port,
      permissionHandler: async () => ({ decision: 'allow' }),
    });
    expect(result.ok).toBe(true);
    expect(result.final?.text).toBe('omp final answer');
    expect(result.usage).toEqual({
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      costUsd: 0.02,
      costKnown: true,
    });
    expect(result.toolCallCount).toBe(1);
    const events: HarnessCanonicalEvent[] = result.events;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_call_started',
          callId: 't1',
          name: 'mcp__docs__search',
          source: { kind: 'mcp', serverId: 'docs' },
          category: 'mcp',
        }),
        expect.objectContaining({
          type: 'tool_call_finished',
          callId: 't1',
          durationMs: 12,
          status: 'succeeded',
        }),
        expect.objectContaining({
          type: 'permission_requested',
          requestId: 'perm-1',
          tool: { kind: 'mcp', server: 'docs', tool: 'search' },
          source: 'mcp',
        }),
        expect.objectContaining({
          type: 'permission_resolved',
          requestId: 'perm-1',
          decision: 'allow',
        }),
        expect.objectContaining({ type: 'usage' }),
        expect.objectContaining({ type: 'final', text: 'omp final answer' }),
      ]),
    );
    expect(responses).toEqual([
      { type: 'permission_response', request_id: 'perm-1', decision: 'allow' },
    ]);
    expect(JSON.stringify(events)).not.toContain('mcp-token-omp');
    expect(port.spawns[0]!.args.join(' ')).not.toContain('mcp-token-omp');
  });

  test('denies permissions with a non-blank message, bounds tool events and maps failures', async () => {
    const denyPort = new FakePort();
    const responses: unknown[] = [];
    denyPort.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('permission_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'final', text: 'denied run' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'permission_request',
          id: 'perm-deny',
          tool_name: 'Bash',
          arguments: { command: 'ls' },
        });
      });
    };
    const denied = await createOmpAdapter({ mode: 'rpc' }).run(baseTask, {
      port: denyPort,
      permissionHandler: async () => ({ decision: 'deny', message: '' }),
    });
    expect(denied.ok).toBe(true);
    expect(responses[0]).toMatchObject({
      type: 'permission_response',
      request_id: 'perm-deny',
      decision: 'deny',
      message: 'Permission denied by policy',
    });
    const resolved = denied.events.find((event) => event.type === 'permission_resolved');
    expect(
      resolved?.type === 'permission_resolved' && resolved.message?.trim().length,
    ).toBeGreaterThan(0);

    const capPort = new FakePort();
    capPort.onSpawn = (record) => {
      queueMicrotask(() => {
        for (let index = 0; index < 5; index += 1) {
          emitLine(record.child, { type: 'tool_start', id: `c-${index}`, name: 'Read' });
        }
        emitLine(record.child, { type: 'result', text: 'done' });
        record.child.exit(0, null);
      });
    };
    const capped = await createOmpAdapter({ mode: 'headless' }).run(baseTask, {
      port: capPort,
      maxCanonicalEvents: 2,
    });
    expect(capped.ok).toBe(true);
    expect(capped.events).toHaveLength(2);
    expect(capped.eventsTruncated).toBe(true);
    expect(capped.droppedEvents).toBeGreaterThan(0);
    expect(capped.toolCallCount).toBe(5);

    const errorPort = new FakePort();
    errorPort.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, { type: 'error', message: 'Rate limit exceeded' });
        record.child.exit(0, null);
      });
    };
    const errored = await createOmpAdapter().run(baseTask, { port: errorPort });
    expect(errored.ok).toBe(false);
    expect(errored.error?.code).toBe('llm_rate_limited');
    expect(errored.error?.retryable).toBe(true);

    const timeoutPort = new FakePort();
    const timedOut = await createOmpAdapter().run(
      { ...baseTask, timeoutMs: 10 },
      { port: timeoutPort },
    );
    expect(timedOut.error?.code).toBe('llm_timeout');
    expect(timeoutPort.kills[0]).toEqual({
      pid: -timeoutPort.spawns[0]!.child.pid,
      signal: 'SIGTERM',
    });

    const malformedPort = new FakePort();
    malformedPort.onSpawn = (record) => {
      queueMicrotask(() => record.child.stdout.emit('bad-json\n'));
    };
    const malformed = await createOmpAdapter().run(baseTask, { port: malformedPort });
    expect(malformed.error?.code).toBe('provider_protocol_error');
  });
});
