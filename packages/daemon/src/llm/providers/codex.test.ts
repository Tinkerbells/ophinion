import { mkdtemp, rm } from 'node:fs/promises';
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
import { createCodexAdapter } from './codex.js';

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
  readonly #errorListeners = new Set<(error: NodeJS.ErrnoException) => void>();
  constructor(pid: number) {
    this.pid = pid;
  }
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }
  onError(listener: (error: NodeJS.ErrnoException) => void): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }
  kill(): boolean {
    return true;
  }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener(code, signal);
  }
  fail(error: NodeJS.ErrnoException): void {
    for (const listener of [...this.#errorListeners]) listener(error);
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
  #nextPid = 3000;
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
  prompt: 'Generate a quiz',
  cwd: '/workspace',
  tier: 'workspace',
  network: true,
  preapproved: [
    { kind: 'tool', name: 'web_search' },
    { kind: 'mcp', server: 'docs', tool: 'search' },
  ],
  mcpEndpoint: {
    url: 'http://127.0.0.1:4555/mcp',
    token: 'mcp-token-codex',
    serverName: 'ophinion',
  },
  timeoutMs: 100,
};

describe('codex adapter', () => {
  test('builds headless flags, tier mapping, native preapprovals and env-only MCP token', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-codex-'));
    try {
      const adapter = createCodexAdapter({
        command: 'codex-test',
        model: 'gpt-5-codex',
        hostConsent: true,
        extraArgs: ['--extra'],
      });
      const invocation = adapter.buildInvocation({
        ...baseTask,
        cwd: workdir,
        responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      });
      expect(invocation.command).toBe('codex-test');
      expect(invocation.args).toEqual(
        expect.arrayContaining([
          'exec',
          '--json',
          '--color',
          'never',
          '--model',
          'gpt-5-codex',
          '--sandbox',
          'workspace-write',
          '--ask-for-approval',
          'on-request',
          '-c',
          'sandbox_workspace_write.network_access=true',
          '-c',
          'tools.web_search=true',
          '-c',
          'tools.allowed=["web_search"]',
          '-c',
          'mcp_servers.docs.enabled_tools=["search"]',
          '-c',
          'mcp_servers.ophinion.enabled_tools=["web_search"]',
          '-c',
          'mcp_servers.ophinion.enabled=true',
          '-c',
          'mcp_servers.ophinion.url=http://127.0.0.1:4555/mcp',
          '-c',
          'mcp_servers.ophinion.bearer_token_env_var=OPHINION_MCP_TOKEN',
          '--output-schema',
          '--extra',
        ]),
      );
      expect(invocation.args.join(' ')).not.toContain('mcp-token-codex');
      expect(invocation.envOverrides?.OPHINION_MCP_TOKEN).toBe('mcp-token-codex');
      expect(invocation.stdin).toBe('Generate a quiz');
      expect(invocation.closeStdin).toBe(true);
      expect(invocation.files).toHaveLength(1);
      expect(invocation.files?.[0]?.content).toContain('"type": "object"');

      const noTools = adapter.buildInvocation({ ...baseTask, tier: 'no_tools' });
      expect(noTools.args).toEqual(
        expect.arrayContaining(['--sandbox', 'read-only', '--ask-for-approval', 'never']),
      );
      expect(noTools.args).toContain('tools.enabled=false');
      expect(noTools.args.join(' ')).not.toContain('mcp_servers.ophinion');
      expect(noTools.envOverrides?.OPHINION_MCP_TOKEN).toBeUndefined();
      expect(noTools.files).toEqual([]);

      const host = adapter.buildInvocation({ ...baseTask, tier: 'host' });
      expect(host.args).toEqual(
        expect.arrayContaining(['--sandbox', 'danger-full-access', '--ask-for-approval', 'never']),
      );

      const noNetwork = adapter.buildInvocation({ ...baseTask, network: false });
      expect(noNetwork.args).toEqual(
        expect.arrayContaining([
          'sandbox_workspace_write.network_access=false',
          'tools.web_search=false',
        ]),
      );

      const noConsent = createCodexAdapter();
      expect(noConsent.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
      expect(() => noConsent.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
        HarnessInvocationError,
      );
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('probes version/auth and feature-gates structured output and MCP support', async () => {
    const makeProbePort = (version: string, authCode: number, authText: string): FakePort => {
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
    const adapter = createCodexAdapter();
    const ready = await adapter.probe({ port: makeProbePort('0.50.0', 0, 'Logged in') });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('0.50.0');
    expect(ready.capabilities.structuredOutput).toBe(true);
    expect(ready.capabilities.coreMcpTools).toBe(true);
    expect(ready.capabilities.streaming).toBe(false);
    expect(ready.capabilities).not.toHaveProperty('reasoningStream');

    const old = await adapter.probe({ port: makeProbePort('0.20.0', 0, 'Logged in') });
    expect(old.status.state).toBe('ready');
    expect(old.capabilities.structuredOutput).toBe(false);
    expect(old.capabilities.coreMcpTools).toBe(false);

    const missingPort = new FakePort();
    missingPort.onSpawn = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    const missing = await adapter.probe({ port: missingPort });
    expect(missing.status.state).toBe('not_installed');

    const unauthenticated = await adapter.probe({
      port: makeProbePort('0.50.0', 1, 'Not logged in'),
    });
    expect(unauthenticated.status.state).toBe('unauthenticated');
  });

  test('parses item events, permission requests, usage and structured final output', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-codex-run-'));
    try {
      const port = new FakePort();
      const handlerRequests: unknown[] = [];
      port.onSpawn = (record) => {
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'item.started',
            item: { type: 'command_execution', id: 'cmd-1', name: 'Bash' },
          });
          emitLine(record.child, {
            type: 'item.completed',
            item: {
              type: 'command_execution',
              id: 'cmd-1',
              status: 'completed',
              duration_ms: 25,
            },
          });
          emitLine(record.child, {
            type: 'item.started',
            item: { type: 'mcp_tool_call', id: 'mcp-1', server: 'docs', tool: 'search' },
          });
          emitLine(record.child, {
            type: 'item.completed',
            item: {
              type: 'mcp_tool_call',
              id: 'mcp-1',
              server: 'docs',
              tool: 'search',
              status: 'completed',
              duration_ms: 10,
            },
          });
          emitLine(record.child, {
            type: 'permission_request',
            request_id: 'req-1',
            tool: 'mcp__docs__search',
            arguments: { query: 'x', token: 'mcp-token-codex' },
          });
          emitLine(record.child, {
            type: 'item.completed',
            item: { type: 'agent_message', id: 'msg-1', text: '{"ok":true}' },
          });
          emitLine(record.child, {
            type: 'turn.completed',
            usage: { input_tokens: 7, output_tokens: 3 },
          });
          record.child.exit(0, null);
        });
      };
      const adapter = createCodexAdapter();
      const result = await adapter.run(
        {
          ...baseTask,
          cwd: workdir,
          responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        },
        {
          port,
          permissionHandler: async (request) => {
            handlerRequests.push(request);
            return { decision: 'allow' };
          },
        },
      );
      expect(result.ok).toBe(true);
      expect(result.error).toBeNull();
      expect(result.final).toEqual({ text: '{"ok":true}', structured: { ok: true } });
      expect(result.usage).toEqual({
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
        costUsd: null,
        costKnown: false,
      });
      expect(result.toolCallCount).toBe(2);
      const events: HarnessCanonicalEvent[] = result.events;
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'output',
            delta: '{"ok":true}',
          }),
          expect.objectContaining({
            type: 'tool_call_started',
            callId: 'cmd-1',
            name: 'Bash',
            category: 'shell',
          }),
          expect.objectContaining({
            type: 'tool_call_finished',
            callId: 'cmd-1',
            name: 'Bash',
            durationMs: 25,
            status: 'succeeded',
          }),
          expect.objectContaining({
            type: 'tool_call_started',
            callId: 'mcp-1',
            source: { kind: 'mcp', serverId: 'docs' },
            category: 'mcp',
          }),
          expect.objectContaining({
            type: 'permission_requested',
            requestId: 'req-1',
            tool: { kind: 'mcp', server: 'docs', tool: 'search' },
            source: 'mcp',
          }),
          expect.objectContaining({
            type: 'permission_resolved',
            requestId: 'req-1',
            decision: 'allow',
          }),
          expect.objectContaining({ type: 'final', text: '{"ok":true}' }),
        ]),
      );
      expect(handlerRequests).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('mcp-token-codex');
      expect(port.spawns[0]!.args.join(' ')).not.toContain('mcp-token-codex');
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('maps turn failures, bounds tool events and kills on timeout/malformed stream', async () => {
    const failurePort = new FakePort();
    failurePort.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'turn.failed',
          error: { message: 'Unauthorized: invalid API key' },
        });
        record.child.exit(0, null);
      });
    };
    const failed = await createCodexAdapter().run(baseTask, { port: failurePort });
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe('llm_auth_failed');
    expect(failed.error?.retryable).toBe(false);
    expect(failed.events.some((event) => event.type === 'error')).toBe(true);

    const capPort = new FakePort();
    capPort.onSpawn = (record) => {
      queueMicrotask(() => {
        for (let index = 0; index < 5; index += 1) {
          emitLine(record.child, {
            type: 'item.completed',
            item: {
              type: 'command_execution',
              id: `cap-${index}`,
              status: 'completed',
            },
          });
        }
        emitLine(record.child, {
          type: 'item.completed',
          item: { type: 'agent_message', id: 'msg', text: 'done' },
        });
        record.child.exit(0, null);
      });
    };
    const capped = await createCodexAdapter().run(baseTask, {
      port: capPort,
      maxCanonicalEvents: 2,
    });
    expect(capped.ok).toBe(true);
    expect(capped.events).toHaveLength(2);
    expect(capped.eventsTruncated).toBe(true);
    expect(capped.droppedEvents).toBeGreaterThan(0);
    expect(capped.toolCallCount).toBe(5);

    const timeoutPort = new FakePort();
    const timedOut = await createCodexAdapter().run(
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
      queueMicrotask(() => record.child.stdout.emit('{malformed\n'));
    };
    const malformed = await createCodexAdapter().run(baseTask, { port: malformedPort });
    expect(malformed.error?.code).toBe('provider_protocol_error');
  });
});
