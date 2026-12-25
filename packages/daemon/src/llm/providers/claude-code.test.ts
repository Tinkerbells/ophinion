import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { HarnessCanonicalEvent, HarnessRunTask } from './harness-process.js';
import {
  HarnessInvocationError,
  type HarnessChild,
  type HarnessReadable,
  type HarnessWritable,
  type ProcessPort,
  type ProcessSpawnOptions,
} from './harness-process.js';
import { createClaudeCodeAdapter } from './claude-code.js';

class FakeWritable implements HarnessWritable {
  readonly writes: string[] = [];
  ended = false;
  onWrite: ((text: string) => void) | undefined;
  readonly #errorListeners = new Set<(error: Error) => void>();
  write(chunk: string | Uint8Array): boolean {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    this.writes.push(text);
    this.onWrite?.(text);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  onError(listener: (error: Error) => void): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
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
  readonly killed: (NodeJS.Signals | undefined)[] = [];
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
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal);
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
  #nextPid = 2000;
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
  prompt: 'Explain the loop',
  cwd: '/workspace',
  tier: 'workspace',
  network: true,
  preapproved: [
    { kind: 'tool', name: 'web_search' },
    { kind: 'mcp', server: 'docs', tool: 'search' },
  ],
  mcpEndpoint: {
    url: 'http://127.0.0.1:4555/mcp',
    token: 'mcp-token-claude',
    serverName: 'ophinion',
  },
  timeoutMs: 100,
};

const fileFreeTask: HarnessRunTask = { ...baseTask, mcpEndpoint: undefined };

describe('claude-code adapter', () => {
  test('maps command, headless flags, tiers, grants, preapprovals and MCP config without argv secrets', () => {
    const adapter = createClaudeCodeAdapter({
      command: 'claude-test',
      model: 'sonnet',
      hostConsent: true,
      extraArgs: ['--debug'],
    });
    const workspaceInvocation = adapter.buildInvocation(baseTask);
    expect(workspaceInvocation.command).toBe('claude-test');
    expect(workspaceInvocation.args).toEqual(
      expect.arrayContaining([
        '--print',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--model',
        'sonnet',
        '--permission-mode',
        'acceptEdits',
        '--allowedTools',
        'web_search',
        'mcp__docs__search',
        'mcp__ophinion__web_search',
        'WebFetch',
        'WebSearch',
        '--mcp-config',
        '--debug',
      ]),
    );
    expect(workspaceInvocation.args.join(' ')).not.toContain('mcp-token-claude');
    expect(workspaceInvocation.files).toHaveLength(1);
    expect(workspaceInvocation.files?.[0]?.content).toContain('Bearer mcp-token-claude');
    expect(workspaceInvocation.files?.[0]?.content).toContain('http://127.0.0.1:4555/mcp');
    expect(workspaceInvocation.stdin).toContain('Explain the loop');
    expect(workspaceInvocation.stdin).toContain('"type":"user"');
    expect(workspaceInvocation.closeStdin).toBe(false);

    const noTools = adapter.buildInvocation({ ...baseTask, tier: 'no_tools' });
    expect(noTools.args).toEqual(expect.arrayContaining(['--tools', '']));
    expect(noTools.args).not.toContain('--allowedTools');
    expect(noTools.args).not.toContain('--mcp-config');
    expect(noTools.files).toEqual([]);

    const host = adapter.buildInvocation({ ...baseTask, tier: 'host' });
    expect(host.args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']));

    const noNetwork = adapter.buildInvocation({ ...baseTask, network: false });
    expect(noNetwork.args).toEqual(
      expect.arrayContaining(['--disallowedTools', 'WebFetch', '--disallowedTools', 'WebSearch']),
    );

    const noConsent = createClaudeCodeAdapter();
    expect(noConsent.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
    expect(() => noConsent.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
      HarnessInvocationError,
    );
    expect(adapter.capabilities().permissionTiers).toContain('host');
  });

  test('advertises partial text and displayable reasoning capabilities', () => {
    const capabilities = createClaudeCodeAdapter().capabilities();
    expect(capabilities.streaming).toBe(true);
    expect(capabilities.reasoningStream).toBe(true);
  });

  test('streams partial text and thinking deltas without duplicating completed assistant text', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-claude-partial-'));
    try {
      const port = new FakePort();
      const live: HarnessCanonicalEvent[] = [];
      port.onSpawn = (record) => {
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'stream_event',
            event: { type: 'message_start', message: { role: 'assistant', content: [] } },
          });
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'weigh ' },
            },
          });
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'text_delta', text: 'Hel' },
            },
          });
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'text_delta', text: 'lo' },
            },
          });
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'more' },
            },
          });
          emitLine(record.child, {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Hello' }] },
          });
          emitLine(record.child, { type: 'result', result: 'Hello' });
          record.child.exit(0, null);
        });
      };
      const result = await createClaudeCodeAdapter().run(
        { ...fileFreeTask, cwd: workdir },
        { port, onCanonicalEvent: (event) => live.push(event) },
      );
      expect(result.ok).toBe(true);
      expect(result.final?.text).toBe('Hello');
      expect(
        live
          .filter((event) => event.type === 'output' || event.type === 'reasoning')
          .map((event) => [
            event.type,
            event.type === 'output' || event.type === 'reasoning' ? event.delta : '',
          ]),
      ).toEqual([
        ['reasoning', 'weigh '],
        ['output', 'Hel'],
        ['output', 'lo'],
        ['reasoning', 'more'],
      ]);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('probes version, auth state, missing executable and feature-gates capabilities', async () => {
    const port = new FakePort();
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('2.1.0 (Claude Code)\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit('{"loggedIn":true}\n');
        record.child.exit(0, null);
      });
    };
    const adapter = createClaudeCodeAdapter();
    const ready = await adapter.probe({ port });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('2.1.0');
    expect(ready.capabilities.coreMcpTools).toBe(true);

    const oldPort = new FakePort();
    oldPort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('0.9.0\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit('{"loggedIn":true}\n');
        record.child.exit(0, null);
      });
    };
    const gated = await adapter.probe({ port: oldPort });
    expect(gated.status.state).toBe('ready');
    expect(gated.capabilities.coreMcpTools).toBe(false);

    const missingPort = new FakePort();
    missingPort.onSpawn = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    const missing = await adapter.probe({ port: missingPort });
    expect(missing.status.state).toBe('not_installed');
    expect(missing.status.diagnostic?.length).toBeGreaterThan(0);

    const unauthenticatedPort = new FakePort();
    unauthenticatedPort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('1.2.3\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit('Not logged in\n');
        record.child.exit(1, null);
      });
    };
    const unauthenticated = await adapter.probe({ port: unauthenticatedPort });
    expect(unauthenticated.status.state).toBe('unauthenticated');
  });

  test('parses stream-json events, tool lifecycle, permission allow flow and final usage', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-claude-'));
    try {
      const port = new FakePort();
      const controlResponses: unknown[] = [];
      port.onSpawn = (record) => {
        record.child.stdin.onWrite = (text) => {
          if (!text.includes('control_response')) return;
          controlResponses.push(JSON.parse(text));
          queueMicrotask(() => {
            emitLine(record.child, {
              type: 'result',
              subtype: 'success',
              result: 'final answer',
              usage: { input_tokens: 10, output_tokens: 5 },
              total_cost_usd: 0.01,
            });
            record.child.exit(0, null);
          });
        };
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'working' },
                { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          });
          emitLine(record.child, {
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: false }],
            },
          });
          emitLine(record.child, {
            type: 'control_request',
            request: {
              subtype: 'can_use_tool',
              request_id: 'perm-1',
              tool_name: 'mcp__docs__search',
              input: { query: 'x', token: 'mcp-token-claude' },
            },
          });
        });
      };
      const adapter = createClaudeCodeAdapter();
      const result = await adapter.run(
        { ...baseTask, cwd: workdir },
        {
          port,
          permissionHandler: async () => ({ decision: 'allow' }),
        },
      );
      expect(result.ok).toBe(true);
      expect(result.error).toBeNull();
      expect(result.final?.text).toBe('final answer');
      expect(result.usage).toEqual({
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUsd: 0.01,
        costKnown: true,
      });
      expect(result.toolCallCount).toBe(1);
      const events: HarnessCanonicalEvent[] = result.events;
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'output', delta: 'working' }),
          expect.objectContaining({
            type: 'tool_call_started',
            callId: 'tu1',
            name: 'Bash',
            category: 'shell',
          }),
          expect.objectContaining({
            type: 'tool_call_finished',
            callId: 'tu1',
            name: 'Bash',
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
          expect.objectContaining({ type: 'final', text: 'final answer' }),
        ]),
      );
      const permissionEvent = events.find((event) => event.type === 'permission_requested');
      expect(JSON.stringify(permissionEvent)).not.toContain('mcp-token-claude');
      expect(
        permissionEvent?.type === 'permission_requested' && permissionEvent.argumentsPreview,
      ).toContain('[redacted]');
      expect(controlResponses).toHaveLength(1);
      expect(controlResponses[0]).toMatchObject({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'perm-1',
          response: { behavior: 'allow' },
        },
      });
      await expect(access(join(workdir, '.ophinion-mcp.json'))).rejects.toThrow();
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('returns a non-blank deny message and denies when no handler is present', async () => {
    const runWithDeny = async (withHandler: boolean) => {
      const port = new FakePort();
      const responses: unknown[] = [];
      port.onSpawn = (record) => {
        record.child.stdin.onWrite = (text) => {
          if (!text.includes('control_response')) return;
          responses.push(JSON.parse(text));
          queueMicrotask(() => {
            emitLine(record.child, { type: 'result', result: 'done' });
            record.child.exit(0, null);
          });
        };
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'permission_request',
            id: 'perm-deny',
            tool_name: 'Bash',
            input: { command: 'rm -rf' },
          });
        });
      };
      const result = await createClaudeCodeAdapter().run(
        { ...baseTask, tier: 'no_tools' },
        {
          port,
          ...(withHandler
            ? { permissionHandler: async () => ({ decision: 'deny', message: '' }) }
            : {}),
        },
      );
      return { result, responses };
    };

    const withHandler = await runWithDeny(true);
    expect(withHandler.result.ok).toBe(true);
    expect(withHandler.responses[0]).toMatchObject({
      response: {
        request_id: 'perm-deny',
        response: { behavior: 'deny', message: 'Permission denied by policy' },
      },
    });
    const denyEvent = withHandler.result.events.find(
      (event) => event.type === 'permission_resolved',
    );
    expect(denyEvent).toMatchObject({ decision: 'deny' });
    expect(
      denyEvent?.type === 'permission_resolved' && denyEvent.message?.trim().length,
    ).toBeGreaterThan(0);

    const withoutHandler = await runWithDeny(false);
    expect(withoutHandler.result.ok).toBe(true);
    expect(withoutHandler.responses[0]).toMatchObject({
      response: { response: { behavior: 'deny' } },
    });
  });

  test('surfaces harness error events as structured errors and bounds canonical events', async () => {
    const port = new FakePort();
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'result',
          is_error: true,
          result: 'Invalid API key',
        });
        record.child.exit(0, null);
      });
    };
    const authFailure = await createClaudeCodeAdapter().run(fileFreeTask, { port });
    expect(authFailure.ok).toBe(false);
    expect(authFailure.error?.code).toBe('llm_auth_failed');
    expect(authFailure.error?.retryable).toBe(false);

    const capPort = new FakePort();
    capPort.onSpawn = (record) => {
      queueMicrotask(() => {
        for (let index = 0; index < 6; index += 1) {
          emitLine(record.child, {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: `chunk-${index}` },
                { type: 'tool_use', id: `call-${index}`, name: 'Read', input: {} },
              ],
            },
          });
        }
        emitLine(record.child, { type: 'result', result: 'done' });
        record.child.exit(0, null);
      });
    };
    const capped = await createClaudeCodeAdapter().run(fileFreeTask, {
      port: capPort,
      maxCanonicalEvents: 3,
    });
    expect(capped.ok).toBe(true);
    expect(capped.events).toHaveLength(3);
    expect(capped.eventsTruncated).toBe(true);
    expect(capped.droppedEvents).toBeGreaterThan(0);
    expect(capped.toolCallCount).toBe(6);
  });

  test('kills the process tree on timeout and maps malformed streams', async () => {
    const timeoutPort = new FakePort();
    const result = await createClaudeCodeAdapter().run(
      { ...fileFreeTask, timeoutMs: 10 },
      { port: timeoutPort },
    );
    expect(result.timedOut).toBe(true);
    expect(result.error?.code).toBe('llm_timeout');
    expect(timeoutPort.kills[0]).toEqual({
      pid: -timeoutPort.spawns[0]!.child.pid,
      signal: 'SIGTERM',
    });

    const malformedPort = new FakePort();
    malformedPort.onSpawn = (record) => {
      queueMicrotask(() => record.child.stdout.emit('not json\n'));
    };
    const malformed = await createClaudeCodeAdapter().run(fileFreeTask, { port: malformedPort });
    expect(malformed.error?.code).toBe('provider_protocol_error');
  });
});
