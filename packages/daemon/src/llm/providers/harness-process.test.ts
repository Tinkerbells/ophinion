import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  HarnessInvocationError,
  HarnessProcess,
  createNodeProcessPort,
  type HarnessChild,
  type HarnessReadable,
  type HarnessRunTask,
  type HarnessWritable,
  type ProcessPort,
  type ProcessSpawnOptions,
} from './harness-process.js';
import { createAcpAdapter } from './acp.js';
import { createClaudeCodeAdapter } from './claude-code.js';
import { createCodexAdapter } from './codex.js';
import { createOmpAdapter } from './omp.js';
import { createPiAdapter } from './pi.js';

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
  readonly platform: NodeJS.Platform;
  readonly spawns: SpawnRecord[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  onSpawn: ((record: SpawnRecord) => void) | undefined;
  killBehavior: ((pid: number, signal: NodeJS.Signals | 0, port: FakePort) => boolean) | undefined;
  #nextPid = 1000;

  constructor(platform: NodeJS.Platform = 'linux') {
    this.platform = platform;
  }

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
    if (this.killBehavior) return this.killBehavior(pid, signal, this);
    return true;
  }

  findChild(pid: number): FakeChild | undefined {
    return this.spawns.find((record) => record.child.pid === Math.abs(pid))?.child;
  }
}

function exitOnSignal(port: FakePort, ignoreTerm: boolean): void {
  port.killBehavior = (pid, signal) => {
    const child = port.findChild(pid);
    if (!child || child.exited) return false;
    if (signal === 'SIGTERM' && ignoreTerm) return true;
    child.exit(null, signal === 0 ? null : (signal as NodeJS.Signals));
    return true;
  };
}

describe('HarnessProcess', () => {
  test('spawns without a shell, delivers stdin prompt, filters env and parses split JSONL', async () => {
    const port = new FakePort();
    exitOnSignal(port, false);
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        record.child.stdout.emit('{"type":"first"');
        record.child.stdout.emit(',"value":1}\n{"type":"second"}\n');
        record.child.stderr.emit('warning line\n');
        record.child.exit(0, null);
      });
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: ['--headless', '--flag'],
      cwd: '/workspace',
      env: { PATH: '/bin', HOME: '/home/user', DAEMON_SECRET: 'must-not-leak', LANG: 'C' },
      envAllowlist: ['PATH', 'HOME'],
      envOverrides: { OPHINION_TEST: '1' },
      stdinPayload: 'hello prompt\n',
      closeStdin: true,
      port,
    });
    const result = await process.start();
    expect(result.error).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(result.events).toEqual([{ type: 'first', value: 1 }, { type: 'second' }]);
    expect(result.stderr).toContain('warning line');
    expect(result.cleanup.spawned).toBe(true);
    expect(result.cleanup.alreadyExited).toBe(true);
    expect(port.spawns).toHaveLength(1);
    const spawn = port.spawns[0]!;
    expect(spawn.command).toBe('harness-cli');
    expect(spawn.args).toEqual(['--headless', '--flag']);
    expect(spawn.options.shell).toBe(false);
    expect(spawn.options.detached).toBe(true);
    expect(spawn.options.cwd).toBe('/workspace');
    expect(spawn.options.env).toEqual({
      PATH: '/bin',
      HOME: '/home/user',
      OPHINION_TEST: '1',
    });
    expect(spawn.child.stdin.writes.join('')).toBe('hello prompt\n');
    expect(spawn.child.stdin.ended).toBe(true);
  });

  test('bounds stdout, stderr and event buffers with overflow markers', async () => {
    const port = new FakePort();
    exitOnSignal(port, false);
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        for (let index = 0; index < 6; index += 1) {
          record.child.stdout.emit(`${JSON.stringify({ type: 'event', index })}\n`);
        }
        record.child.stderr.emit('e'.repeat(200));
        record.child.exit(0, null);
      });
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      maxStdoutBytes: 32,
      maxStderrBytes: 16,
      maxEvents: 2,
      port,
    });
    const result = await process.start();
    expect(result.events).toHaveLength(2);
    expect(result.eventsTruncated).toBe(true);
    expect(result.droppedEvents).toBe(4);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(16);
    expect(result.error).toBeNull();
  });

  test('maps malformed JSON lines to provider_protocol_error and kills the tree', async () => {
    const port = new FakePort();
    exitOnSignal(port, false);
    port.onSpawn = (record) => {
      queueMicrotask(() => record.child.stdout.emit('this is not json\n'));
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      killGraceMs: 50,
    });
    const result = await process.start();
    expect(result.error?.code).toBe('provider_protocol_error');
    expect(result.protocolError).not.toBeNull();
    expect(result.cleanup.gracefulKillSent).toBe(true);
    expect(result.cleanup.killAttempts).toBe(1);
    expect(port.kills).toEqual([{ pid: -port.spawns[0]!.child.pid, signal: 'SIGTERM' }]);
  });

  test('times out with graceful then forced process-group kill', async () => {
    const port = new FakePort();
    exitOnSignal(port, true);
    const reported: unknown[] = [];
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      timeoutMs: 10,
      killGraceMs: 10,
      forceExitWaitMs: 500,
      reporter: (error) => reported.push(error),
    });
    const result = await process.start();
    expect(result.timedOut).toBe(true);
    expect(result.error?.code).toBe('llm_timeout');
    expect(result.error?.retryable).toBe(true);
    expect(port.kills).toEqual([
      { pid: -port.spawns[0]!.child.pid, signal: 'SIGTERM' },
      { pid: -port.spawns[0]!.child.pid, signal: 'SIGKILL' },
    ]);
    expect(result.cleanup.gracefulKillSent).toBe(true);
    expect(result.cleanup.forcedKillSent).toBe(true);
    expect(result.cleanup.killAttempts).toBe(2);
    expect(result.cleanup.errors).toEqual([]);
    expect(reported).toEqual([]);
  });

  test('cancels through AbortSignal and does not spawn for a pre-aborted signal', async () => {
    const port = new FakePort();
    exitOnSignal(port, false);
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        controller.abort();
        record.child.exit(null, 'SIGTERM');
      });
    };
    const controller = new AbortController();
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      signal: controller.signal,
    });
    const result = await process.start();
    expect(result.cancelled).toBe(true);
    expect(result.error?.code).toBe('llm_cancelled');
    expect(result.error?.retryable).toBe(false);

    const abortedPort = new FakePort();
    const preAborted = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port: abortedPort,
      signal: AbortSignal.abort(),
    });
    const preResult = await preAborted.start();
    expect(preResult.cancelled).toBe(true);
    expect(preResult.error?.code).toBe('llm_cancelled');
    expect(abortedPort.spawns).toHaveLength(0);
  });

  test('maps spawn errors and non-zero exits to bounded errors', async () => {
    const spawnPort = new FakePort();
    spawnPort.onSpawn = () => {
      const error = Object.assign(new Error('spawn harness-cli ENOENT'), { code: 'ENOENT' });
      throw error;
    };
    const reported: unknown[] = [];
    const failed = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port: spawnPort,
      reporter: (error) => reported.push(error),
    });
    const failedResult = await failed.start();
    expect(failedResult.spawnErrorCode).toBe('ENOENT');
    expect(failedResult.error?.code).toBe('llm_unavailable');
    expect(failedResult.error?.details).toEqual({ reason: 'not_installed' });
    expect(failedResult.cleanup.spawned).toBe(false);
    expect(reported).toHaveLength(1);

    const exitPort = new FakePort();
    exitOnSignal(exitPort, false);
    exitPort.onSpawn = (record) => {
      queueMicrotask(() => record.child.exit(3, null));
    };
    const exited = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port: exitPort,
    });
    const exitResult = await exited.start();
    expect(exitResult.exitCode).toBe(3);
    expect(exitResult.error?.code).toBe('llm_unavailable');
    expect(exitResult.error?.details).toEqual({ exitCode: 3 });
    expect(exitResult.error?.retryable).toBe(true);
  });

  test('uses taskkill for graceful then forced kill on Windows', async () => {
    const port = new FakePort('win32');
    let mainChild: FakeChild | null = null;
    port.onSpawn = (record) => {
      if (record.command === 'harness-cli') {
        mainChild = record.child;
        return;
      }
      if (record.command === 'taskkill' && record.args.includes('/F')) {
        queueMicrotask(() => mainChild?.exit(null, 'SIGKILL'));
      }
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      timeoutMs: 10,
      killGraceMs: 10,
      forceExitWaitMs: 500,
    });
    const result = await process.start();
    expect(result.timedOut).toBe(true);
    expect(result.error?.code).toBe('llm_timeout');
    const taskkillSpawns = port.spawns.filter((spawn) => spawn.command === 'taskkill');
    expect(taskkillSpawns).toHaveLength(2);
    expect(taskkillSpawns[0]!.args).toEqual(['/PID', String(mainChild!.pid), '/T']);
    expect(taskkillSpawns[1]!.args).toEqual(['/PID', String(mainChild!.pid), '/T', '/F']);
    expect(taskkillSpawns[0]!.options.shell).toBe(false);
    expect(result.cleanup.gracefulKillSent).toBe(true);
    expect(result.cleanup.forcedKillSent).toBe(true);
  });

  test('reports cleanup failures and resolves after the force-exit bound', async () => {
    const port = new FakePort();
    const reported: { phase: unknown }[] = [];
    port.killBehavior = () => {
      throw new Error('EPERM');
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      timeoutMs: 5,
      killGraceMs: 5,
      forceExitWaitMs: 10,
      reporter: (_error, context) => reported.push({ phase: context.phase }),
    });
    const result = await process.start();
    expect(result.timedOut).toBe(true);
    expect(result.cleanup.errors.length).toBeGreaterThanOrEqual(3);
    expect(result.cleanup.errors.at(-1)).toBe('process did not exit after forced kill');
    expect(reported.map((entry) => entry.phase)).toContain('harness_graceful_kill');
    expect(reported.map((entry) => entry.phase)).toContain('harness_force_kill_timeout');
  });

  test('runs a real fixture child process with stdin prompt and JSONL output', async () => {
    const script = [
      "let data='';",
      "process.stdin.on('data', (chunk) => { data += chunk; });",
      "process.stdin.on('end', () => {",
      "  process.stdout.write(JSON.stringify({ type: 'fixture', prompt: data }) + '\\n');",
      "  process.stderr.write('fixture-stderr\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'done' }) + '\\n');",
      '});',
    ].join('');
    const harness = new HarnessProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      envAllowlist: ['PATH', 'HOME', 'TMPDIR'],
      stdinPayload: 'REAL-PROMPT-TOKEN\n',
      closeStdin: true,
      timeoutMs: 5_000,
      port: createNodeProcessPort(),
    });
    const result = await harness.start();
    expect(result.error).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({
      type: 'fixture',
      prompt: 'REAL-PROMPT-TOKEN\n',
    });
    expect(result.events[1]).toEqual({ type: 'done' });
    expect(result.stderr).toContain('fixture-stderr');
    expect(result.cleanup.spawned).toBe(true);
  }, 10_000);

  test('force-kills a real fixture process that ignores SIGTERM', async () => {
    const script =
      "process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000);";
    const harness = new HarnessProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      envAllowlist: ['PATH', 'HOME', 'TMPDIR'],
      closeStdin: false,
      timeoutMs: 100,
      killGraceMs: 50,
      forceExitWaitMs: 2_000,
      port: createNodeProcessPort(),
    });
    const result = await harness.start();
    expect(result.timedOut).toBe(true);
    expect(result.error?.code).toBe('llm_timeout');
    expect(result.cleanup.gracefulKillSent).toBe(true);
    expect(result.cleanup.forcedKillSent).toBe(true);
    expect(result.cleanup.errors).toEqual([]);
  }, 10_000);
});

describe('harness adapter contract', () => {
  const token = 'task-scoped-secret-token-xyz';
  const baseTask: HarnessRunTask = {
    prompt: 'CONTRACT-PROMPT',
    cwd: '/workspace',
    tier: 'workspace',
    network: true,
    preapproved: [
      { kind: 'tool', name: 'web_search' },
      { kind: 'mcp', server: 'docs', tool: 'search' },
    ],
    mcpEndpoint: { url: 'http://127.0.0.1:4555/mcp', token, serverName: 'ophinion' },
    timeoutMs: 100,
  };

  test('host tier is not advertised without consent and fails before spawning', () => {
    for (const adapter of [
      createClaudeCodeAdapter(),
      createCodexAdapter(),
      createOmpAdapter(),
      createPiAdapter(),
      createAcpAdapter(),
    ]) {
      expect(adapter.capabilities().permissionTiers).not.toContain('host');
      expect(() => adapter.buildInvocation({ ...baseTask, tier: 'host' })).toThrow(
        HarnessInvocationError,
      );
    }
    for (const adapter of [
      createClaudeCodeAdapter({ hostConsent: true }),
      createCodexAdapter({ hostConsent: true }),
      createOmpAdapter({ hostConsent: true }),
      createPiAdapter({ hostConsent: true }),
      createAcpAdapter({ hostConsent: true }),
    ]) {
      expect(adapter.capabilities().permissionTiers).toContain('host');
      expect(adapter.buildInvocation({ ...baseTask, tier: 'host' }).args).toBeDefined();
    }
  });

  test('passes preapprovals natively and never puts the MCP token in argv or logs', async () => {
    const claude = createClaudeCodeAdapter();
    const claudeInvocation = claude.buildInvocation(baseTask);
    expect(claudeInvocation.args).toContain('mcp__docs__search');
    expect(claudeInvocation.args).toContain('web_search');
    expect(claudeInvocation.args.join(' ')).not.toContain(token);
    expect(claudeInvocation.stdin).toContain('CONTRACT-PROMPT');
    expect(claudeInvocation.files?.[0]?.content).toContain(token);

    const codex = createCodexAdapter();
    const codexInvocation = codex.buildInvocation(baseTask);
    expect(codexInvocation.args).toContain('mcp_servers.docs.enabled_tools=["search"]');
    expect(codexInvocation.args).toContain('tools.allowed=["web_search"]');
    expect(codexInvocation.args.join(' ')).not.toContain(token);
    expect(codexInvocation.envOverrides?.OPHINION_MCP_TOKEN).toBe(token);

    const omp = createOmpAdapter();
    const ompInvocation = omp.buildInvocation(baseTask);
    expect(ompInvocation.args).toContain('mcp__docs__search');
    expect(ompInvocation.args).toContain('web_search');
    expect(ompInvocation.args.join(' ')).not.toContain(token);
    expect(ompInvocation.envOverrides?.OPHINION_MCP_TOKEN).toBe(token);
    expect(ompInvocation.stdin).toContain('CONTRACT-PROMPT');

    const pi = createPiAdapter();
    const piInvocation = pi.buildInvocation(baseTask);
    expect(piInvocation.args).toContain('mcp__docs__search');
    expect(piInvocation.args).toContain('web_search');
    expect(piInvocation.args.join(' ')).not.toContain(token);
    expect(piInvocation.files?.[0]?.content).toContain(token);
    expect(piInvocation.stdin).toContain('CONTRACT-PROMPT');

    const acp = createAcpAdapter();
    const acpInvocation = acp.buildInvocation(baseTask);
    expect(acpInvocation.args.join(' ')).not.toContain(token);
    expect(JSON.stringify(acpInvocation.envOverrides ?? {})).not.toContain(token);

    const workdir = await mkdtemp(join(tmpdir(), 'ophinion-harness-contract-'));
    try {
      for (const adapter of [claude, codex, omp, pi, acp]) {
        const reported: unknown[] = [];
        const port = new FakePort();
        port.onSpawn = () => {
          const error = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
          throw error;
        };
        const result = await adapter.run(
          { ...baseTask, cwd: workdir },
          { port, reporter: (error, context) => reported.push({ error, context }) },
        );
        expect(result.ok).toBe(false);
        expect(JSON.stringify(reported)).not.toContain(token);
        expect(JSON.stringify(result)).not.toContain(token);
      }
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test('exposes canonical capabilities and adapter type identifiers', () => {
    const adapters = [
      createClaudeCodeAdapter(),
      createCodexAdapter(),
      createOmpAdapter(),
      createPiAdapter(),
      createAcpAdapter(),
    ];
    expect(adapters.map((adapter) => adapter.type)).toEqual([
      'claude-code',
      'codex',
      'omp',
      'pi',
      'acp',
    ]);
    const expected = {
      'claude-code': { streaming: true, reasoningStream: true },
      codex: { streaming: false, reasoningStream: false },
      omp: { streaming: true, reasoningStream: false },
      pi: { streaming: true, reasoningStream: true },
      acp: { streaming: true, reasoningStream: true },
    } as const;
    for (const adapter of adapters) {
      const capabilities = adapter.capabilities();
      expect(capabilities.harnessTools).toBe(true);
      expect(capabilities.permissionTiers).toEqual(['no_tools', 'workspace']);
      expect(capabilities.toolCategories).toContain('mcp');
      expect(capabilities.usageReporting).toBe(true);
      const expectation = expected[adapter.type as keyof typeof expected];
      expect(capabilities.streaming).toBe(expectation.streaming);
      if (expectation.reasoningStream) expect(capabilities.reasoningStream).toBe(true);
      else expect(capabilities).not.toHaveProperty('reasoningStream');
    }
  });
});

describe('HarnessProcess shutdown and escalation characterization', () => {
  test('cancellation escalates to forced kill when SIGTERM is ignored and ignores late exits', async () => {
    const port = new FakePort();
    exitOnSignal(port, true);
    const controller = new AbortController();
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      signal: controller.signal,
      killGraceMs: 15,
      forceExitWaitMs: 500,
    });
    const running = process.start();
    expect(port.spawns).toHaveLength(1);
    controller.abort();
    const result = await running;
    const pid = port.spawns[0]!.child.pid;
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.error).toMatchObject({ code: 'llm_cancelled', retryable: false });
    expect(port.kills).toEqual([
      { pid: -pid, signal: 'SIGTERM' },
      { pid: -pid, signal: 'SIGKILL' },
    ]);
    expect(result.cleanup).toMatchObject({
      gracefulKillSent: true,
      forcedKillSent: true,
      killAttempts: 2,
      errors: [],
    });

    controller.abort();
    port.findChild(pid)?.exit(1, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(port.kills).toHaveLength(2);
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  test('shutdown escalates to forced kill, reports owner stop and is idempotent', async () => {
    const port = new FakePort();
    exitOnSignal(port, true);
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      killGraceMs: 15,
      forceExitWaitMs: 500,
    });
    const running = process.start();
    const stopped = process.shutdown();
    const result = await running;
    await stopped;
    const pid = port.spawns[0]!.child.pid;
    expect(result.stoppedByOwner).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.error).toBeNull();
    expect(port.kills).toEqual([
      { pid: -pid, signal: 'SIGTERM' },
      { pid: -pid, signal: 'SIGKILL' },
    ]);
    expect(result.cleanup).toMatchObject({
      gracefulKillSent: true,
      forcedKillSent: true,
      killAttempts: 2,
      errors: [],
    });

    await process.shutdown();
    expect(port.kills).toHaveLength(2);
  });
});

describe('HarnessProcess cleanup timers', () => {
  test('does not leave a pending timer when a signal kill exits synchronously', async () => {
    const port = new FakePort();
    exitOnSignal(port, false);
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        record.child.stdout.emit('{bad json}\n');
        record.child.exit(null, 'SIGTERM');
      });
    };
    const process = new HarnessProcess({
      command: 'harness-cli',
      args: [],
      cwd: '/workspace',
      port,
      killGraceMs: 1_000,
      forceExitWaitMs: 1_000,
    });
    const started = Date.now();
    const result = await process.start();
    expect(result.error?.code).toBe('provider_protocol_error');
    expect(Date.now() - started).toBeLessThan(500);
  });
});
