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
import { createOmpAdapter, OMP_ISOLATED_MCP_FLAGS } from './omp.js';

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

const OMP_COMPATIBLE_HELP = [
  'omp v19.8.14',
  ...OMP_ISOLATED_MCP_FLAGS.map((flag) => `      ${flag}`),
].join('\n');

function compatibleOmpPort(
  options: { version?: string; help?: string; auth?: string } = {},
): FakePort {
  const port = new FakePort();
  port.onSpawn = (record) => {
    queueMicrotask(() => {
      if (record.args.includes('--version')) {
        record.child.stdout.emit(`${options.version ?? '19.8.14'}\n`);
        record.child.exit(0, null);
        return;
      }
      if (record.args.includes('--help')) {
        record.child.stdout.emit(`${options.help ?? OMP_COMPATIBLE_HELP}\n`);
        record.child.exit(0, null);
        return;
      }
      record.child.stdout.emit(`${options.auth ?? '{"models":[{"provider":"x","id":"y"}]}'}\n`);
      record.child.exit(0, null);
    });
  };
  return port;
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

    const noTools = headless.buildInvocation({
      ...baseTask,
      tier: 'no_tools',
      reasoningLevel: 'xhigh',
    });
    expect(noTools.args).toContain('--thinking=xhigh');
    expect(noTools.args).toContain('--no-tools');
    expect(noTools.args).not.toContain('--allowed-tool');
    expect(noTools.envOverrides?.OPHINION_MCP_TOKEN).toBeUndefined();

    const host = rpc.buildInvocation({ ...baseTask, tier: 'host', reasoningLevel: 'high' });
    expect(host.args).toContain('--thinking=high');
    expect(host.args).toEqual(expect.arrayContaining(['--permission-mode', 'host']));

    const noConsent = createOmpAdapter();
    expect(noConsent.capabilities().permissionTiers).toEqual(['no_tools', 'workspace']);
    expect(() => noConsent.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
      HarnessInvocationError,
    );
    expect(createOmpAdapter().capabilities().streaming).toBe(true);
    expect(createOmpAdapter().capabilities().reasoningStream).toBe(true);
  });

  test('probes status/auth and gates isolated MCP capability on exact version and help contract', async () => {
    const makePort = (
      version: string,
      authCode: number,
      authText: string,
      helpText = '',
    ): FakePort => {
      const port = new FakePort();
      port.onSpawn = (record) => {
        queueMicrotask(() => {
          if (record.args.includes('--version')) {
            record.child.stdout.emit(`${version}\n`);
            record.child.exit(0, null);
            return;
          }
          if (record.args.includes('--help')) {
            record.child.stdout.emit(`${helpText}\n`);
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
    expect(createOmpAdapter().capabilities().coreMcpTools).toBe(false);
    expect(createOmpAdapter().capabilities().isolatedMcpTools).toBe(false);
    const ready = await adapter.probe({
      port: makePort('19.8.14', 0, 'Logged in', OMP_COMPATIBLE_HELP),
    });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('19.8.14');
    expect(ready.capabilities.coreMcpTools).toBe(true);
    expect(ready.capabilities.isolatedMcpTools).toBe(true);

    const old = await adapter.probe({
      port: makePort('18.18.8', 0, 'Logged in', OMP_COMPATIBLE_HELP),
    });
    expect(old.capabilities.coreMcpTools).toBe(false);
    expect(old.capabilities.isolatedMcpTools).toBe(false);
    const unverifiedHelp = await adapter.probe({ port: makePort('19.8.14', 0, 'Logged in') });
    expect(unverifiedHelp.capabilities.coreMcpTools).toBe(false);
    expect(unverifiedHelp.capabilities.isolatedMcpTools).toBe(false);
    const future = await adapter.probe({
      port: makePort('19.8.15', 0, 'Logged in', OMP_COMPATIBLE_HELP),
    });
    expect(future.capabilities.coreMcpTools).toBe(false);
    expect(future.capabilities.isolatedMcpTools).toBe(false);

    const missingPort = new FakePort();
    missingPort.onSpawn = () => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    };
    const missing = await adapter.probe({ port: missingPort });
    expect(missing.status.state).toBe('not_installed');

    const unauthenticated = await adapter.probe({
      port: makePort('19.8.14', 1, 'Not authenticated', OMP_COMPATIBLE_HELP),
    });
    expect(unauthenticated.status.state).toBe('unauthenticated');
  });

  test('isolated task-MCP invocation uses only verified flags and keeps the token in task config', async () => {
    const adapter = createOmpAdapter({ command: 'omp-test', model: 'omp-model' });
    const isolatedTask: HarnessRunTask = {
      ...baseTask,
      tier: 'no_tools',
      network: false,
      preapproved: [],
      isolatedMcp: true,
      mcpToolNames: ['core_learning_get_plan', 'core_learning_present'],
    };
    expect(() => adapter.buildInvocation(isolatedTask)).toThrow(HarnessInvocationError);
    const probed = await adapter.probe({ port: compatibleOmpPort() });
    expect(probed.capabilities.isolatedMcpTools).toBe(true);
    const invocation = adapter.buildInvocation(isolatedTask);
    expect(invocation.args).toEqual([
      '--mode',
      'rpc',
      '--no-session',
      '--no-title',
      '--model',
      'omp-model',
      '--system-prompt',
      'You are a careful tutor. Follow the task instructions and use only the provided tools.',
      '--tools',
      'mcp__ophinion_core_learning_get_plan,mcp__ophinion_core_learning_present',
      '--only-mcp',
      'ophinion',
      '--no-extensions',
      '--no-skills',
      '--no-rules',
      '--no-context-files',
      '--no-lsp',
      '--no-pty',
      '--no-judge',
      '--no-spotlight',
    ]);
    for (const forbidden of [
      '--no-tools',
      '--headless',
      '--rpc',
      '--output-format',
      '--permission-mode',
      '--allowed-tool',
      '--network',
      '--no-network',
    ]) {
      expect(invocation.args).not.toContain(forbidden);
    }
    expect(invocation.args.join(' ')).not.toContain('mcp-token-omp');
    expect(invocation.envOverrides).toEqual({ PI_AUTO_QA: '0' });
    expect(invocation.closeStdin).toBe(false);
    expect(JSON.parse(invocation.stdin ?? '')).toEqual({
      type: 'prompt',
      id: 'ophinion-prompt-1',
      message: 'Check my understanding',
    });
    expect(invocation.files).toHaveLength(1);
    expect(invocation.files?.[0]?.path).toBe('/workspace/.omp/mcp.json');
    expect(JSON.parse(invocation.files?.[0]?.content ?? '{}')).toEqual({
      mcpServers: {
        ophinion: {
          type: 'http',
          url: 'http://127.0.0.1:4555/mcp',
          headers: { Authorization: 'Bearer mcp-token-omp' },
          enabled: true,
          instructions: false,
        },
      },
    });

    const extraArgs = createOmpAdapter({
      command: 'omp-test',
      extraArgs: ['--auto-approve'],
    });
    await extraArgs.probe({ port: compatibleOmpPort() });
    expect(() => extraArgs.buildInvocation(isolatedTask)).toThrow(HarnessInvocationError);
  });

  test('runs isolated task MCP over actual rpc events and refuses when re-probe contract is lost', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ophinion-omp-isolated-'));
    try {
      const port = compatibleOmpPort();
      let promptSpawn: SpawnRecord | undefined;
      port.onSpawn = (record) => {
        if (!record.args.includes('--version') && !record.args.includes('--help')) {
          promptSpawn = record;
          record.child.stdin.onWrite = (text) => {
            if (!text.includes('"type":"prompt"')) return;
            queueMicrotask(() => {
              emitLine(record.child, {
                type: 'message_start',
                message: { role: 'assistant', content: [] },
              });
              emitLine(record.child, {
                type: 'tool_execution_start',
                toolCallId: 'call-1',
                toolName: 'mcp__ophinion_core_learning_get_plan',
                args: {},
              });
              emitLine(record.child, {
                type: 'tool_execution_end',
                toolCallId: 'call-1',
                toolName: 'mcp__ophinion_core_learning_get_plan',
                result: { content: [{ type: 'text', text: 'ok' }] },
                isError: false,
              });
              emitLine(record.child, {
                type: 'message_end',
                message: actualAssistantMessage('tutor final'),
              });
              emitLine(record.child, {
                type: 'turn_end',
                message: actualAssistantMessage('tutor final'),
              });
              emitLine(record.child, {
                type: 'agent_end',
                messages: [actualAssistantMessage('tutor final')],
                yielded: true,
                isTerminal: true,
              });
              emitLine(record.child, {
                type: 'prompt_result',
                id: 'ophinion-prompt-1',
                agentInvoked: true,
                status: 'completed',
                sessionSettled: true,
              });
              record.child.exit(0, null);
            });
          };
          return;
        }
        queueMicrotask(() => {
          if (record.args.includes('--version')) {
            record.child.stdout.emit('omp/19.8.14\n');
            record.child.exit(0, null);
            return;
          }
          record.child.stdout.emit(`${OMP_COMPATIBLE_HELP}\n`);
          record.child.exit(0, null);
        });
      };
      const task: HarnessRunTask = {
        ...baseTask,
        prompt: 'tutor prompt',
        cwd,
        tier: 'no_tools',
        network: false,
        preapproved: [],
        isolatedMcp: true,
        mcpToolNames: ['core_learning_get_plan', 'core_learning_present'],
      };
      const result = await createOmpAdapter({ command: 'omp-test', model: 'omp-model' }).run(task, {
        port,
      });
      expect(result.ok).toBe(true);
      expect(result.final?.text).toBe('tutor final');
      expect(result.toolCallCount).toBe(1);
      expect(result.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'tool_call_started',
            callId: 'call-1',
            source: { kind: 'mcp', serverId: 'ophinion' },
            category: 'mcp',
          }),
          expect.objectContaining({
            type: 'tool_call_finished',
            callId: 'call-1',
            status: 'succeeded',
          }),
          expect.objectContaining({ type: 'final', text: 'tutor final' }),
        ]),
      );
      expect(promptSpawn?.args).toContain('--tools');
      expect(promptSpawn?.args).toContain(
        'mcp__ophinion_core_learning_get_plan,mcp__ophinion_core_learning_present',
      );

      const refusedPort = compatibleOmpPort({
        help: OMP_COMPATIBLE_HELP.replace('--only-mcp', '--different-flag'),
      });
      const refused = await createOmpAdapter({ command: 'omp-test', model: 'omp-model' }).run(
        task,
        { port: refusedPort },
      );
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('unauthorized');
      expect(refusedPort.spawns).toHaveLength(2);
      expect(refusedPort.spawns.map((spawn) => spawn.args)).toEqual([['--version'], ['--help']]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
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

const actualAssistantUsage = {
  input: 100,
  output: 12,
  cacheRead: 20,
  cacheWrite: 5,
  totalTokens: 137,
  reasoningTokens: 8,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0025 },
};

function actualAssistantMessage(
  text: string,
  options: {
    stopReason?: string;
    errorMessage?: string;
    thinking?: string;
    usage?: unknown;
  } = {},
): Record<string, unknown> {
  const content: unknown[] = [];
  if (options.thinking !== undefined) {
    content.push({
      type: 'thinking',
      thinking: options.thinking,
      thinkingSignature: 'reasoning_content',
    });
  }
  content.push({ type: 'text', text });
  return {
    role: 'assistant',
    content,
    usage: options.usage ?? actualAssistantUsage,
    stopReason: options.stopReason ?? 'stop',
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
  };
}

function emitActualTurn(
  child: FakeChild,
  assistant: Record<string, unknown>,
  options: { rpc?: boolean } = {},
): void {
  emitLine(child, {
    type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text: 'Check my understanding' }] },
  });
  emitLine(child, {
    type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Check my understanding' }] },
  });
  emitLine(child, {
    type: 'message_start',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }] },
  });
  emitLine(child, {
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hidden reasoning' },
  });
  emitLine(child, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_start', contentIndex: 1 },
  });
  emitLine(child, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'pong' },
  });
  emitLine(child, {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: 'pong' },
  });
  emitLine(child, { type: 'message_end', message: assistant });
  emitLine(child, { type: 'turn_end', message: assistant, toolResults: [] });
  emitLine(child, {
    type: 'agent_end',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Check my understanding' }] },
      assistant,
    ],
    yielded: true,
  });
  if (options.rpc) {
    emitLine(child, {
      type: 'prompt_result',
      id: 'ophinion-prompt-1',
      agentInvoked: true,
      status: 'completed',
      sessionSettled: true,
    });
  }
}

describe('omp workspace rpc streaming', () => {
  test('streams text and reasoning deltas, suppressing duplicate full-message text', async () => {
    const port = new FakePort();
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'message_start',
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }] },
        });
        emitLine(record.child, {
          type: 'message_update',
          assistantMessageEvent: {
            type: 'thinking_delta',
            contentIndex: 0,
            delta: 'hidden reasoning',
          },
        });
        emitLine(record.child, {
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'po' },
        });
        emitLine(record.child, {
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'ng' },
        });
        emitLine(record.child, {
          type: 'message_end',
          message: actualAssistantMessage('pong', { thinking: 'hidden reasoning' }),
        });
        emitLine(record.child, {
          type: 'usage',
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
        });
        emitLine(record.child, { type: 'result', text: 'pong' });
        record.child.exit(0, null);
      });
    };
    const adapter = createOmpAdapter({ mode: 'rpc' });
    expect(adapter.capabilities().streaming).toBe(true);
    expect(adapter.capabilities().reasoningStream).toBe(true);
    const result = await adapter.run(
      { ...baseTask, preapproved: [], mcpEndpoint: undefined },
      { port },
    );
    expect(result.ok).toBe(true);
    expect(result.final?.text).toBe('pong');
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
      costUsd: null,
      costKnown: false,
    });
    expect(result.events.filter((event) => event.type === 'output')).toEqual([
      { type: 'output', delta: 'po' },
      { type: 'output', delta: 'ng' },
    ]);
    expect(result.events.filter((event) => event.type === 'reasoning')).toEqual([
      { type: 'reasoning', delta: 'hidden reasoning' },
    ]);
    expect(result.final?.text).not.toContain('hidden');
  });
});

describe('omp no_tools CLI compatibility', () => {
  test('uses actual omp flags, stdin-only prompt, no session and no tools', () => {
    const task: HarnessRunTask = {
      ...baseTask,
      tier: 'no_tools',
      network: false,
      preapproved: [],
      mcpEndpoint: undefined,
    };
    const headless = createOmpAdapter({
      command: 'omp-test',
      model: 'omp-model',
      mode: 'headless',
    });
    const headlessInvocation = headless.buildInvocation(task);
    expect(headlessInvocation.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--mode',
        'json',
        '--no-session',
        '--no-title',
        '--model',
        'omp-model',
        '--no-tools',
        '--no-lsp',
        '--no-extensions',
        '--no-skills',
        '--no-rules',
        '--no-context-files',
      ]),
    );
    for (const forbidden of [
      '--rpc',
      '--headless',
      '--output-format',
      '--permission-mode',
      '--allowed-tool',
      '--network',
      '--no-network',
      '--approval-mode',
      '--offline',
      '--tools',
    ]) {
      expect(headlessInvocation.args).not.toContain(forbidden);
    }
    expect(headlessInvocation.stdin).toBe('Check my understanding');
    expect(headlessInvocation.closeStdin).toBe(true);
    expect(headlessInvocation.cwd).toBe('/workspace');
    expect(headlessInvocation.envOverrides).toEqual({});

    const rpc = createOmpAdapter({ command: 'omp-test', mode: 'rpc' });
    const rpcInvocation = rpc.buildInvocation(task);
    expect(rpcInvocation.args).toEqual(
      expect.arrayContaining([
        '--mode',
        'rpc',
        '--no-session',
        '--no-title',
        '--no-tools',
        '--no-lsp',
        '--no-extensions',
        '--no-skills',
        '--no-rules',
        '--no-context-files',
      ]),
    );
    expect(rpcInvocation.args).not.toContain('-p');
    expect(rpcInvocation.args).not.toContain('--rpc');
    expect(rpcInvocation.args).not.toContain('--output-format');
    expect(rpcInvocation.args).not.toContain('Check my understanding');
    expect(JSON.parse(rpcInvocation.stdin ?? '')).toEqual({
      type: 'prompt',
      id: 'ophinion-prompt-1',
      message: 'Check my understanding',
    });
    expect(rpcInvocation.closeStdin).toBe(false);

    const extraArgs = createOmpAdapter({
      mode: 'headless',
      extraArgs: ['--tools', 'bash'],
    });
    expect(() => extraArgs.buildInvocation(task)).toThrow(HarnessInvocationError);
  });

  test('parses actual headless JSONL final text, usage and streams reasoning separately', async () => {
    const port = new FakePort();
    const assistant = actualAssistantMessage('pong', { thinking: 'hidden reasoning' });
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        emitLine(record.child, { type: 'session', version: 3, id: 's1', cwd: '/workspace' });
        emitLine(record.child, { type: 'agent_start' });
        emitLine(record.child, { type: 'turn_start' });
        emitActualTurn(record.child, assistant);
        record.child.exit(0, null);
      });
    };
    const task: HarnessRunTask = {
      ...baseTask,
      tier: 'no_tools',
      network: false,
      preapproved: [],
      mcpEndpoint: undefined,
    };
    const result = await createOmpAdapter({ mode: 'headless' }).run(task, { port });
    expect(result.ok).toBe(true);
    expect(result.final?.text).toBe('pong');
    expect(result.toolCallCount).toBe(0);
    expect(result.usage).toEqual({
      inputTokens: 125,
      outputTokens: 12,
      totalTokens: 137,
      costUsd: 0.0025,
      costKnown: true,
    });
    const events: HarnessCanonicalEvent[] = result.events;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'output', delta: 'pong' }),
        expect.objectContaining({ type: 'reasoning', delta: 'hidden reasoning' }),
        expect.objectContaining({ type: 'usage' }),
        expect.objectContaining({ type: 'final', text: 'pong' }),
      ]),
    );
    expect(events.filter((event) => event.type === 'output')).toEqual([
      { type: 'output', delta: 'pong' },
    ]);
    expect(events.filter((event) => event.type === 'reasoning')).toEqual([
      { type: 'reasoning', delta: 'hidden reasoning' },
    ]);
    expect(result.final?.text).toBe('pong');
    expect(port.spawns[1]!.child.stdin.writes.join('')).toBe('Check my understanding');
  });

  test('parses actual rpc prompt/result protocol and maps prompt errors', async () => {
    const port = new FakePort();
    const writes: unknown[] = [];
    const assistant = actualAssistantMessage('pong', { thinking: 'hidden reasoning' });
    port.onSpawn = (record) => {
      if (record.args.includes('--version')) {
        queueMicrotask(() => {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
        });
        return;
      }
      record.child.stdin.onWrite = (text) => {
        const line = text.trim();
        if (line.length === 0) return;
        writes.push(JSON.parse(line));
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'ready',
            protocolVersion: 1,
            supportedProtocolVersions: [1, 2],
            maxFrameBytes: 1048576,
            maxReassembledFrameBytes: 67108864,
          });
          emitLine(record.child, {
            type: 'response',
            id: 'ophinion-prompt-1',
            command: 'prompt',
            success: true,
            data: { agentInvoked: true },
          });
          emitActualTurn(record.child, assistant, { rpc: true });
          record.child.exit(0, null);
        });
      };
    };
    const result = await createOmpAdapter({ mode: 'rpc' }).run(
      { ...baseTask, tier: 'no_tools', preapproved: [], mcpEndpoint: undefined },
      { port },
    );
    expect(writes).toEqual([
      { type: 'prompt', id: 'ophinion-prompt-1', message: 'Check my understanding' },
    ]);
    expect(result.ok).toBe(true);
    expect(result.final?.text).toBe('pong');
    expect(result.usage.inputTokens).toBe(125);
    expect(result.events).toEqual(
      expect.arrayContaining([{ type: 'reasoning', delta: 'hidden reasoning' }]),
    );
    expect(result.final?.text).not.toContain('hidden');
    expect(port.spawns[1]!.child.stdin.ended).toBe(true);

    const errorPort = new FakePort();
    errorPort.onSpawn = (record) => {
      if (record.args.includes('--version')) {
        queueMicrotask(() => {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
        });
        return;
      }
      record.child.stdin.onWrite = () => {
        queueMicrotask(() => {
          emitLine(record.child, {
            type: 'prompt_result',
            id: 'ophinion-prompt-1',
            agentInvoked: false,
            status: 'error',
            error: { message: 'Unauthorized', httpStatus: 401, retryable: false },
            sessionSettled: true,
          });
          record.child.exit(0, null);
        });
      };
    };
    const unauth = await createOmpAdapter({ mode: 'rpc' }).run(
      { ...baseTask, tier: 'no_tools', preapproved: [], mcpEndpoint: undefined },
      { port: errorPort },
    );
    expect(unauth.ok).toBe(false);
    expect(unauth.error?.code).toBe('llm_auth_failed');
    expect(unauth.error?.retryable).toBe(false);
  });

  test('discovers models from omp models JSON with bounded metadata and no prompt or tool invocation', async () => {
    const port = new FakePort();
    const modelsJson = JSON.stringify({
      models: [
        {
          provider: 'provider-a',
          id: 'model-1',
          selector: 'provider-a/model-1',
          label: 'Model One',
          contextWindow: 8192,
          maxOutputTokens: 2048,
          supportsTools: false,
          supportsVision: true,
          supportsStructuredOutput: false,
          thinkingOptions: ['low', 'high'],
        },
        { provider: 'provider-a', id: 'model-1', selector: 'provider-a/model-1' },
        { provider: 'provider-b', id: 'model-2', thinking: ['high', 'xhigh'] },
        { id: 'bare-model', name: 'Bare Model' },
        { provider: 'missing-id' },
      ],
    });
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit(`${modelsJson}\n`);
        record.child.exit(0, null);
      });
    };
    const result = await createOmpAdapter({ model: 'provider-a/model-1' }).probe({ port });
    expect(result.status).toEqual({ state: 'ready' });
    expect(result.models).toEqual([
      {
        id: 'provider-a/model-1',
        label: 'Model One',
        supportsTools: false,
        contextWindow: 8192,
        maxOutputTokens: 2048,
        supportsStructuredOutput: false,
        supportsVision: true,
        thinkingOptions: ['low', 'high'],
      },
      {
        id: 'provider-b/model-2',
        label: 'provider-b/model-2',
        supportsTools: true,
        thinkingOptions: ['high', 'xhigh'],
      },
      { id: 'bare-model', label: 'Bare Model', supportsTools: true },
    ]);
    expect(port.spawns.map((record) => record.args)).toEqual([
      ['--version'],
      ['models', '--json', '--no-extensions'],
      ['--help'],
    ]);
    for (const spawn of port.spawns) expect(spawn.child.stdin.writes).toEqual([]);
  });

  test('bounds omp probe discovery on timeout and oversized output', async () => {
    const timeoutPort = new FakePort();
    timeoutPort.onSpawn = (record) => {
      if (record.args.includes('--version')) {
        queueMicrotask(() => {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
        });
      }
    };
    const timedOut = await createOmpAdapter().probe({
      port: timeoutPort,
      timeoutMs: 20,
      killGraceMs: 1,
    });
    expect(timedOut.status.state).toBe('unreachable');
    expect(timedOut.status.diagnostic).toContain('timed out');
    expect(timedOut.models).toBeUndefined();
    expect(timeoutPort.kills.length).toBeGreaterThan(0);

    const oversizedPort = new FakePort();
    oversizedPort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit(`{"models":[{"provider":"x","id":"${'a'.repeat(300_000)}"}]}\n`);
        record.child.exit(0, null);
      });
    };
    const oversized = await createOmpAdapter().probe({ port: oversizedPort });
    expect(oversized.status.state).toBe('unauthenticated');
    expect(oversized.models).toBeUndefined();
    expect(JSON.stringify(oversized)).not.toContain('aaaaaaaaaa');
  });

  test('rejects unusable or truncated model listings and skips blank thinking options', async () => {
    const unusablePort = new FakePort();
    unusablePort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit('{"models":[{"provider":"only-provider"},{"id":""}]}\n');
        record.child.exit(0, null);
      });
    };
    const unusable = await createOmpAdapter().probe({ port: unusablePort });
    expect(unusable.status.state).toBe('unauthenticated');
    expect(unusable.models).toBeUndefined();

    const truncatedPort = new FakePort();
    truncatedPort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit(
          `${' '.repeat(300_000)}${JSON.stringify({
            models: [{ provider: 'provider-a', id: 'model-1' }],
          })}\n`,
        );
        record.child.exit(0, null);
      });
    };
    const truncated = await createOmpAdapter().probe({ port: truncatedPort });
    expect(truncated.status.state).toBe('unauthenticated');
    expect(truncated.models).toBeUndefined();

    const thinkingPort = new FakePort();
    thinkingPort.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/19.8.14\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit(
          `${JSON.stringify({
            models: [
              {
                provider: 'provider-a',
                id: 'model-1',
                thinkingOptions: ['   ', 'high'],
              },
            ],
          })}\n`,
        );
        record.child.exit(0, null);
      });
    };
    const thinking = await createOmpAdapter().probe({ port: thinkingPort });
    expect(thinking.status.state).toBe('ready');
    expect(thinking.models?.[0]?.thinkingOptions).toEqual(['high']);
  });

  test('probes installed omp auth through model catalog JSON', async () => {
    const makePort = (modelsJson: string): FakePort => {
      const port = new FakePort();
      port.onSpawn = (record) => {
        queueMicrotask(() => {
          if (record.args.includes('--version')) {
            record.child.stdout.emit('omp/19.8.14\n');
            record.child.exit(0, null);
            return;
          }
          record.child.stdout.emit(`${modelsJson}\n`);
          record.child.exit(0, null);
        });
      };
      return port;
    };
    const adapter = createOmpAdapter();
    const authenticatedPort = makePort(
      '{"models":[{"provider":"alibaba-token-plan","id":"deepseek-v4.1-flash-1214"}]}',
    );
    const ready = await adapter.probe({ port: authenticatedPort });
    expect(ready.status.state).toBe('ready');
    expect(ready.version).toBe('19.8.14');
    expect(authenticatedPort.spawns[1]!.args).toEqual(['models', '--json', '--no-extensions']);

    const unauthenticated = await adapter.probe({ port: makePort('{"models":[]}') });
    expect(unauthenticated.status.state).toBe('unauthenticated');

    const malformed = await adapter.probe({ port: makePort('not json') });
    expect(malformed.status.state).toBe('unauthenticated');

    const configuredMismatch = createOmpAdapter({
      model: 'alibaba-token-plan/missing-model',
    });
    const mismatch = await configuredMismatch.probe({
      port: makePort(
        '{"models":[{"provider":"alibaba-token-plan","id":"deepseek-v4.1-flash-1214","selector":"alibaba-token-plan/deepseek-v4.1-flash-1214"}]}',
      ),
    });
    expect(mismatch.status.state).toBe('unauthenticated');
    const configuredMatch = createOmpAdapter({
      model: 'alibaba-token-plan/deepseek-v4.1-flash-1214',
    });
    const match = await configuredMatch.probe({
      port: makePort(
        '{"models":[{"provider":"alibaba-token-plan","id":"deepseek-v4.1-flash-1214","selector":"alibaba-token-plan/deepseek-v4.1-flash-1214"}]}',
      ),
    });
    expect(match.status.state).toBe('ready');
  });

  test('gates no_tools capability and invocation on OMP version', async () => {
    const oldRunPort = new FakePort();
    oldRunPort.onSpawn = (record) => {
      queueMicrotask(() => {
        record.child.stdout.emit(
          record.args.includes('--version') ? 'omp/18.18.8\n' : 'unexpected',
        );
        record.child.exit(0, null);
      });
    };
    const oldRun = await createOmpAdapter({ mode: 'headless', model: 'x/y' }).run(
      { ...baseTask, tier: 'no_tools', preapproved: [], mcpEndpoint: undefined },
      { port: oldRunPort },
    );
    expect(oldRun.ok).toBe(false);
    expect(oldRun.error?.code).toBe('unauthorized');
    expect(oldRunPort.spawns).toHaveLength(1);
    expect(oldRunPort.spawns[0]?.args).toEqual(['--version']);
    const port = new FakePort();
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        if (record.args.includes('--version')) {
          record.child.stdout.emit('omp/18.18.8\n');
          record.child.exit(0, null);
          return;
        }
        record.child.stdout.emit('{"models":[{"provider":"x","id":"y"}]}\n');
        record.child.exit(0, null);
      });
    };
    const adapter = createOmpAdapter({ mode: 'headless', model: 'x/y' });
    const result = await adapter.probe({ port });
    expect(result.status.state).toBe('ready');
    expect(result.capabilities.permissionTiers).not.toContain('no_tools');
    expect(() =>
      adapter.buildInvocation({
        ...baseTask,
        tier: 'no_tools',
        preapproved: [],
        mcpEndpoint: undefined,
      }),
    ).toThrow(HarnessInvocationError);
  });
});
