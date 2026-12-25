import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { createPiAdapter } from './pi.js';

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
  #nextPid = 5000;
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
  prompt: 'Explain spacing',
  cwd: '/workspace',
  tier: 'workspace',
  network: true,
  preapproved: [
    { kind: 'tool', name: 'web_search' },
    { kind: 'mcp', server: 'docs', tool: 'search' },
  ],
  mcpEndpoint: {
    url: 'http://127.0.0.1:4555/mcp',
    token: 'mcp-token-pi',
    serverName: 'ophinion',
  },
  timeoutMs: 100,
};

const fileFreeTask: HarnessRunTask = { ...baseTask, mcpEndpoint: undefined };

describe('pi adapter', () => {
  test('advertises streaming text and displayable thought capabilities', () => {
    const capabilities = createPiAdapter().capabilities();
    expect(capabilities.streaming).toBe(true);
    expect(capabilities.reasoningStream).toBe(true);
  });

  test('maps headless/rpc modes, flags, preapprovals and config-file MCP attachment', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-pi-'));
    try {
      const headless = createPiAdapter({
        command: 'pi-test',
        model: 'pi-model',
        hostConsent: true,
        extraArgs: ['--extra'],
      });
      const headlessInvocation = headless.buildInvocation({ ...baseTask, cwd: workdir });
      expect(headlessInvocation.args).toEqual(
        expect.arrayContaining([
          '--headless',
          '--output-format',
          'jsonl',
          '--model',
          'pi-model',
          '--permission-mode',
          'workspace',
          '--network',
          '--allowed-tool',
          'web_search',
          'mcp__docs__search',
          'mcp__ophinion__web_search',
          '--mcp-config',
          '--extra',
        ]),
      );
      expect(headlessInvocation.args.join(' ')).not.toContain('mcp-token-pi');
      expect(headlessInvocation.files).toHaveLength(1);
      expect(headlessInvocation.files?.[0]?.content).toContain('Bearer mcp-token-pi');
      expect(headlessInvocation.files?.[0]?.path).toBe(join(workdir, '.ophinion-pi-mcp.json'));
      expect(headlessInvocation.stdin).toBe('Explain spacing');
      expect(headlessInvocation.closeStdin).toBe(true);

      const rpc = createPiAdapter({ mode: 'rpc', hostConsent: true });
      const rpcInvocation = rpc.buildInvocation({ ...baseTask, network: false });
      expect(rpcInvocation.args).toEqual(
        expect.arrayContaining(['--rpc', '--input-format', 'jsonl', '--no-network']),
      );
      expect(rpcInvocation.stdin).toContain('"type":"prompt"');
      expect(rpcInvocation.closeStdin).toBe(false);

      const noTools = rpc.buildInvocation({ ...baseTask, tier: 'no_tools' });
      expect(noTools.args).toContain('--no-tools');
      expect(noTools.args).not.toContain('--allowed-tool');
      expect(noTools.args).not.toContain('--mcp-config');
      expect(noTools.files).toEqual([]);

      const host = rpc.buildInvocation({ ...baseTask, tier: 'host' });
      expect(host.args).toEqual(expect.arrayContaining(['--permission-mode', 'host']));

      const noConsent = createPiAdapter();
      expect(noConsent.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
      expect(() => noConsent.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
        HarnessInvocationError,
      );
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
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
    const adapter = createPiAdapter();
    const ready = await adapter.probe({ port: makePort('0.4.0', 0, 'Logged in') });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('0.4.0');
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
      port: makePort('0.4.0', 1, 'Not authenticated'),
    });
    expect(unauthenticated.status.state).toBe('unauthenticated');
  });

  test('runs rpc permission flow and parses tool/output/usage/final events', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-pi-run-'));
    try {
      const port = new FakePort();
      const responses: unknown[] = [];
      port.onSpawn = (record) => {
        record.child.stdin.onWrite = (text) => {
          if (!text.includes('permission_response')) return;
          responses.push(JSON.parse(text));
          queueMicrotask(() => {
            emitLine(record.child, { type: 'usage', input_tokens: 3, output_tokens: 7 });
            emitLine(record.child, { type: 'final', text: 'pi final answer' });
            record.child.exit(0, null);
          });
        };
        queueMicrotask(() => {
          emitLine(record.child, { type: 'assistant_delta', text: 'partial' });
          emitLine(record.child, { type: 'thinking_delta', delta: 'thought' });
          emitLine(record.child, {
            type: 'message_update',
            assistantMessageEvent: { type: 'thinking_delta', delta: ' more' },
          });
          emitLine(record.child, {
            type: 'tool_start',
            call_id: 'p1',
            tool_name: 'Bash',
            arguments: { command: 'ls' },
          });
          emitLine(record.child, {
            type: 'tool_end',
            call_id: 'p1',
            status: 'failed',
            is_error: true,
            durationMs: 20,
          });
          emitLine(record.child, {
            type: 'permission_request',
            id: 'perm-pi',
            tool_name: 'mcp__docs__search',
            arguments: { query: 'x', token: 'mcp-token-pi' },
          });
        });
      };
      const result = await createPiAdapter({ mode: 'rpc' }).run(
        { ...baseTask, cwd: workdir },
        {
          port,
          permissionHandler: async () => ({ decision: 'allow' }),
        },
      );
      expect(result.ok).toBe(true);
      expect(result.final?.text).toBe('pi final answer');
      expect(result.usage).toEqual({
        inputTokens: 3,
        outputTokens: 7,
        totalTokens: 10,
        costUsd: null,
        costKnown: false,
      });
      expect(result.toolCallCount).toBe(1);
      const events: HarnessCanonicalEvent[] = result.events;
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'output', delta: 'partial' }),
          expect.objectContaining({ type: 'reasoning', delta: 'thought' }),
          expect.objectContaining({ type: 'reasoning', delta: ' more' }),
          expect.objectContaining({
            type: 'tool_call_started',
            callId: 'p1',
            name: 'Bash',
            category: 'shell',
          }),
          expect.objectContaining({
            type: 'tool_call_finished',
            callId: 'p1',
            status: 'failed',
            durationMs: 20,
          }),
          expect.objectContaining({
            type: 'permission_requested',
            requestId: 'perm-pi',
            tool: { kind: 'mcp', server: 'docs', tool: 'search' },
            source: 'mcp',
          }),
          expect.objectContaining({
            type: 'permission_resolved',
            requestId: 'perm-pi',
            decision: 'allow',
          }),
          expect.objectContaining({ type: 'final', text: 'pi final answer' }),
        ]),
      );
      expect(responses).toEqual([
        { type: 'permission_response', request_id: 'perm-pi', decision: 'allow' },
      ]);
      expect(JSON.stringify(events)).not.toContain('mcp-token-pi');
      expect(port.spawns[0]!.args.join(' ')).not.toContain('mcp-token-pi');
      await expect(access(join(workdir, '.ophinion-pi-mcp.json'))).rejects.toThrow();
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('denies with non-blank messages, bounds events and maps failures', async () => {
    const denyPort = new FakePort();
    const responses: unknown[] = [];
    denyPort.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('permission_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'done', result: 'pi denied' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'permission_request',
          tool_name: 'Read',
          arguments: { path: '/etc/passwd' },
        });
      });
    };
    const denied = await createPiAdapter({ mode: 'rpc' }).run(fileFreeTask, {
      port: denyPort,
      permissionHandler: async () => ({ decision: 'deny', message: '' }),
    });
    expect(denied.ok).toBe(true);
    expect(responses[0]).toMatchObject({
      type: 'permission_response',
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
        emitLine(record.child, { type: 'final', text: 'done' });
        record.child.exit(0, null);
      });
    };
    const capped = await createPiAdapter({ mode: 'headless' }).run(fileFreeTask, {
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
        emitLine(record.child, { type: 'error', message: 'Authentication required' });
        record.child.exit(0, null);
      });
    };
    const errored = await createPiAdapter().run(fileFreeTask, { port: errorPort });
    expect(errored.ok).toBe(false);
    expect(errored.error?.code).toBe('llm_auth_failed');
    expect(errored.error?.retryable).toBe(false);

    const timeoutPort = new FakePort();
    const timedOut = await createPiAdapter().run(
      { ...fileFreeTask, timeoutMs: 10 },
      { port: timeoutPort },
    );
    expect(timedOut.error?.code).toBe('llm_timeout');
    expect(timeoutPort.kills[0]).toEqual({
      pid: -timeoutPort.spawns[0]!.child.pid,
      signal: 'SIGTERM',
    });

    const malformedPort = new FakePort();
    malformedPort.onSpawn = (record) => {
      queueMicrotask(() => record.child.stdout.emit('not-json\n'));
    };
    const malformed = await createPiAdapter().run(fileFreeTask, { port: malformedPort });
    expect(malformed.error?.code).toBe('provider_protocol_error');
  });
});
