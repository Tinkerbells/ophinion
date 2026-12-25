import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type {
  ProviderCapabilities,
  RoutingConfig,
  TaskSubmitRequest,
} from '@ophinion/protocol/llm';
import { LlmGateway } from '../gateway.js';
import { GrantStore } from '../grants.js';
import { ProviderRegistry } from '../registry.js';
import { TaskStore } from '../task-store.js';
import type { TaskQueueScheduler } from '../task-queue.js';
import { ToolRegistry } from '../tools.js';
import { WorkspaceManager } from '../workspace.js';
import {
  createDeferred,
  createNodeProcessPort,
  emptyTaskUsage,
  finalizeHarnessAdapterRun,
  HarnessProcess,
  runHarnessStream,
  type HarnessAdapter,
  type HarnessAdapterRunResult,
  type HarnessChild,
  type HarnessRunDeps,
  type HarnessRunResult,
  type HarnessRunTask,
  type ProcessPort,
  type ProcessSpawnOptions,
} from './harness-process.js';

const FIXTURE_CHILD = fileURLToPath(
  new URL('./fixtures/sigterm-ignoring-child.mjs', import.meta.url),
);
const WATCHDOG_MS = 5_000;
const DIRECT_KILL_GRACE_MS = 200;
const GATEWAY_KILL_GRACE_MS = 250;

const FIXTURE_CAPS: ProviderCapabilities = {
  structuredOutput: false,
  streaming: false,
  vision: false,
  toolCalling: false,
  harnessTools: true,
  coreMcpTools: true,
  webTools: false,
  toolCategories: ['other'],
  permissionTiers: ['no_tools', 'workspace'],
  usageReporting: false,
  costReporting: false,
  modelDiscovery: false,
};

interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface ObservedSpawn {
  command: string;
  args: string[];
  options: ProcessSpawnOptions;
  child: HarnessChild;
  pid: number | undefined;
  exit: Promise<ExitInfo>;
  exitInfo: () => ExitInfo | null;
}

/** Delegates to the real Node process port while recording signals, pids and stderr chunks. */
class ObservedPort implements ProcessPort {
  readonly platform: NodeJS.Platform;
  readonly spawns: ObservedSpawn[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  onStderr: ((text: string) => void) | undefined;

  constructor(private readonly base: ProcessPort = createNodeProcessPort()) {
    this.platform = base.platform;
  }

  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): HarnessChild {
    const real = this.base.spawn(command, args, options);
    const emitStderr = (text: string): void => {
      this.onStderr?.(text);
    };
    let exited: ExitInfo | null = null;
    const exitDeferred = createDeferred<ExitInfo>();
    const exit = exitDeferred.promise;
    let detachOwnExit: (() => void) | null = null;
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (exited !== null) return;
      exited = { code, signal };
      const detach = detachOwnExit;
      detachOwnExit = null;
      detach?.();
      exitDeferred.resolve(exited);
    };
    detachOwnExit = real.onExit(settle);
    const stderr = real.stderr
      ? {
          onData(listener: (chunk: string | Uint8Array) => void): () => void {
            return real.stderr!.onData((chunk) => {
              const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              emitStderr(text);
              listener(chunk);
            });
          },
        }
      : null;
    const child: HarnessChild = {
      ...(real.pid !== undefined ? { pid: real.pid } : {}),
      stdin: real.stdin,
      stdout: real.stdout,
      stderr,
      onExit(listener) {
        const current = exited;
        if (current !== null) {
          queueMicrotask(() => listener(current.code, current.signal));
          return () => undefined;
        }
        return real.onExit((code, signal) => {
          settle(code, signal);
          listener(code, signal);
        });
      },
      onError(listener) {
        return real.onError(listener);
      },
      kill(signal) {
        return real.kill(signal);
      },
    };
    this.spawns.push({
      command,
      args: [...args],
      options,
      child,
      pid: real.pid,
      exit,
      exitInfo: () => exited,
    });
    return child;
  }

  kill(pid: number, signal: NodeJS.Signals | 0): boolean {
    this.kills.push({ pid, signal });
    return this.base.kill(pid, signal);
  }

  pidOf(child: HarnessChild): number | undefined {
    return this.spawns.find((spawn) => spawn.child === child)?.pid;
  }
}

class TrackingScheduler implements TaskQueueScheduler {
  readonly #timers = new Map<number, { handle: NodeJS.Timeout; delayMs: number }>();
  #nextId = 1;

  get size(): number {
    return this.#timers.size;
  }

  delays(): number[] {
    return [...this.#timers.values()].map((timer) => timer.delayMs);
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.#nextId;
    this.#nextId += 1;
    const handle = setTimeout(() => {
      this.#timers.delete(id);
      callback();
    }, delayMs);
    handle.unref?.();
    this.#timers.set(id, { handle, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    const entry = this.#timers.get(id);
    if (!entry) return;
    clearTimeout(entry.handle);
    this.#timers.delete(id);
  }

  clearAll(): void {
    for (const entry of this.#timers.values()) clearTimeout(entry.handle);
    this.#timers.clear();
  }
}

interface TimerTracker {
  pending: () => NodeJS.Timeout[];
  clearPending: () => void;
  restore: () => void;
}

/** Captures the harness's own real setTimeout handles so tests can assert they were cleared. */
function trackGlobalTimers(): TimerTracker {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const pending = new Set<NodeJS.Timeout>();
  const patchedSetTimeout = ((handler: unknown, timeout?: unknown, ...args: unknown[]) => {
    if (typeof handler !== 'function') {
      return (originalSetTimeout as (...a: unknown[]) => unknown)(handler, timeout, ...args);
    }
    const handle = originalSetTimeout(
      () => {
        pending.delete(handle);
        (handler as (...a: unknown[]) => void)(...args);
      },
      timeout as number | undefined,
    );
    pending.add(handle);
    return handle;
  }) as typeof setTimeout;
  const patchedClearTimeout = ((handle?: NodeJS.Timeout) => {
    if (handle !== undefined) pending.delete(handle);
    (originalClearTimeout as (h?: NodeJS.Timeout) => void)(handle);
  }) as typeof clearTimeout;
  globalThis.setTimeout = patchedSetTimeout;
  globalThis.clearTimeout = patchedClearTimeout;
  return {
    pending: () => [...pending],
    clearPending: () => {
      for (const handle of pending) originalClearTimeout(handle);
      pending.clear();
    },
    restore: () => {
      if (globalThis.setTimeout === patchedSetTimeout) globalThis.setTimeout = originalSetTimeout;
      if (globalThis.clearTimeout === patchedClearTimeout) {
        globalThis.clearTimeout = originalClearTimeout;
      }
    },
  };
}

async function withWatchdog<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`watchdog timed out: ${label}`)), WATCHDOG_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function reapRemainingChildren(port: ObservedPort): Promise<void> {
  for (const spawn of port.spawns) {
    const pid = spawn.pid;
    if (pid === undefined || spawn.exitInfo() !== null) continue;
    try {
      port.kill(-pid, 'SIGKILL');
    } catch {
      try {
        spawn.child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
    await withWatchdog(spawn.exit, `cleanup reaping child ${pid}`).catch(() => undefined);
  }
}

function createFixtureAdapter(onReady: () => void): HarnessAdapter {
  const run = async (
    task: HarnessRunTask,
    deps: HarnessRunDeps = {},
  ): Promise<HarnessAdapterRunResult> => {
    const invocation = adapter.buildInvocation(task);
    const { processResult } = await runHarnessStream(
      invocation,
      { ...deps, env: process.env, envAllowlist: ['PATH', 'HOME', 'TMPDIR'] },
      {
        onEvent: (event) => {
          if (event.type === 'ready') onReady();
        },
      },
    );
    return finalizeHarnessAdapterRun({
      processResult,
      events: [],
      eventsTruncated: false,
      droppedEvents: 0,
      toolCallCount: 0,
      final: null,
      usage: emptyTaskUsage(),
    });
  };
  const adapter: HarnessAdapter = {
    type: 'test-harness',
    capabilities: () => FIXTURE_CAPS,
    probe: async () => ({ status: { state: 'ready' }, capabilities: FIXTURE_CAPS }),
    buildInvocation: (task) => ({
      command: process.execPath,
      args: [FIXTURE_CHILD],
      cwd: task.cwd,
      stdin: null,
      closeStdin: false,
      ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
    }),
    run,
  };
  return adapter;
}

function submitRequest(nowMs: number): TaskSubmitRequest {
  return {
    idempotencyKey: 'harness-shutdown-fixture',
    purpose: 'chat',
    messages: [{ role: 'user', content: 'fixture prompt' }],
    budget: { maxWallMs: 60_000 },
    deadlineAt: new Date(nowMs + 60_000).toISOString(),
  };
}

interface GatewayFixture {
  dir: string;
  gateway: LlmGateway;
  workspaces: WorkspaceManager;
  taskStore: TaskStore;
}

async function setupGatewayFixture(
  adapter: HarnessAdapter,
  port: ProcessPort,
  scheduler: TaskQueueScheduler,
): Promise<GatewayFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-harness-shutdown-'));
  const now = Date.now();
  const clock = (): number => now;
  const taskStore = new TaskStore({ dataDir: dir, clock, reporter: () => undefined });
  await taskStore.load();
  const grants = new GrantStore({ clock });
  grants.setCallerGrants('caller', ['llm.generate', 'llm.tools']);
  grants.setToolsEnabled(true);
  for (const group of ['web', 'core', 'plugin', 'mcp'] as const) {
    grants.setToolGroup(group, true);
  }
  grants.setConsents({ web: true, network: true, host: true, privateNetwork: true });
  grants.setRouteGrants('default', { coreTools: true, harnessTier: 'workspace' });
  const registry = new ProviderRegistry({
    now: () => new Date(now),
    reportError: () => undefined,
  });
  registry.register({
    type: 'test-harness',
    label: 'Test harness',
    configFields: [],
    createAdapter: () => ({
      capabilities: () => FIXTURE_CAPS,
      status: async () => ({ state: 'ready' }),
      listCatalog: async () => ({
        models: [
          {
            id: 'fixture-model',
            label: 'fixture-model',
            supportsTools: false,
            supportsStructuredOutput: false,
            supportsVision: false,
          },
        ],
      }),
    }),
  });
  registry.upsertConfig({
    id: 'p1',
    type: 'test-harness',
    label: 'Fixture',
    enabled: true,
    settings: {},
    tools: { enabled: true, disabledTools: [] },
  });
  await registry.refreshCatalog('p1');
  const workspaces = new WorkspaceManager({ dataDir: dir, clock });
  await workspaces.init();
  const routing: RoutingConfig = {
    defaultRoute: {
      configId: 'p1',
      model: 'fixture-model',
      toolPolicy: {
        preapproved: [],
        unmatched: 'deny',
        coreTools: true,
        harnessTier: 'workspace',
      },
    },
    purposes: {},
  };
  const gateway = new LlmGateway({
    clock,
    scheduler,
    idFactory: (() => {
      let next = 0;
      return () => `task-${++next}`;
    })(),
    providers: registry,
    getRoutingConfig: () => routing,
    grants,
    taskStore,
    tools: new ToolRegistry(),
    workspace: workspaces,
    harnessAdapters: { 'test-harness': adapter },
    harnessRunDeps: { port, killGraceMs: GATEWAY_KILL_GRACE_MS },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    onError: () => undefined,
    permissionTimeoutMs: 5_000,
  });
  return { dir, gateway, workspaces, taskStore };
}

describe('HarnessProcess real subprocess shutdown', () => {
  test('shutdown escalates SIGTERM-ignoring children, reaps them and clears owned timers and listeners across repeated cycles', async () => {
    const cycles = 3;
    const port = new ObservedPort();
    const abortController = new AbortController();
    const tracker = trackGlobalTimers();
    const pids: number[] = [];
    let activeHarness: HarnessProcess | undefined;
    let activeRun: Promise<HarnessRunResult> | undefined;
    try {
      for (let cycle = 1; cycle <= cycles; cycle += 1) {
        const ready = createDeferred<void>();
        const termObserved = createDeferred<void>();
        let stderrBuffer = '';
        port.onStderr = (text) => {
          stderrBuffer += text;
          if (stderrBuffer.includes('sigterm-observed')) termObserved.resolve();
        };
        const harness = new HarnessProcess({
          command: process.execPath,
          args: [FIXTURE_CHILD],
          cwd: process.cwd(),
          env: process.env,
          envAllowlist: ['PATH', 'HOME', 'TMPDIR'],
          closeStdin: false,
          timeoutMs: 30_000,
          killGraceMs: DIRECT_KILL_GRACE_MS,
          forceExitWaitMs: 2_000,
          port,
          signal: abortController.signal,
          onEvent: (event) => {
            if (event.type === 'ready') ready.resolve();
          },
        });
        const running = harness.start();
        activeHarness = harness;
        activeRun = running;
        await withWatchdog(ready.promise, `cycle ${cycle}: child readiness event`);
        const spawn = port.spawns.at(-1);
        expect(spawn, `cycle ${cycle}: fixture spawn recorded`).toBeDefined();
        const pid = spawn?.pid;
        expect(pid, `cycle ${cycle}: fixture pid`).toBeTypeOf('number');
        if (spawn === undefined || pid === undefined) continue;
        pids.push(pid);
        expect(isProcessAlive(pid), `cycle ${cycle}: child alive after readiness`).toBe(true);

        const stopped = harness.shutdown();
        const duplicateStop = harness.shutdown();
        await withWatchdog(termObserved.promise, `cycle ${cycle}: child observing SIGTERM`);
        const result = await withWatchdog(
          running,
          `cycle ${cycle}: shutdown escalation and reaping`,
        );
        await withWatchdog(stopped, `cycle ${cycle}: shutdown wait resolution`);
        await withWatchdog(duplicateStop, `cycle ${cycle}: duplicate shutdown resolution`);

        expect(result.stoppedByOwner).toBe(true);
        expect(result.cancelled).toBe(false);
        expect(result.timedOut).toBe(false);
        expect(result.error).toBeNull();
        expect(result.exitCode).toBeNull();
        expect(result.exitSignal).toBe('SIGKILL');
        expect(result.cleanup).toMatchObject({
          spawned: true,
          alreadyExited: false,
          gracefulKillSent: true,
          forcedKillSent: true,
          killAttempts: 2,
          errors: [],
        });
        expect(
          port.kills.filter((kill) => Math.abs(kill.pid) === pid),
          `cycle ${cycle}: SIGTERM then SIGKILL on the process group`,
        ).toEqual([
          { pid: -pid, signal: 'SIGTERM' },
          { pid: -pid, signal: 'SIGKILL' },
        ]);
        expect(isProcessAlive(pid), `cycle ${cycle}: child reaped after shutdown`).toBe(false);
        const exit = await withWatchdog(spawn.exit, `cycle ${cycle}: exit barrier`);
        expect(exit).toEqual({ code: null, signal: 'SIGKILL' });
        expect(
          getEventListeners(abortController.signal, 'abort'),
          `cycle ${cycle}: harness abort listener removed`,
        ).toHaveLength(0);
        expect(tracker.pending(), `cycle ${cycle}: harness timers cleared`).toEqual([]);
        activeHarness = undefined;
        activeRun = undefined;
      }
      expect(pids.filter(isProcessAlive), 'no residual live fixture children').toEqual([]);
      abortController.abort();
    } finally {
      if (activeHarness?.running) {
        await withWatchdog(activeHarness.shutdown(), 'cleanup harness shutdown').catch(
          () => undefined,
        );
      }
      if (activeRun !== undefined) {
        await withWatchdog(activeRun, 'cleanup harness result').catch(() => undefined);
      }
      await reapRemainingChildren(port);
      tracker.restore();
      tracker.clearPending();
    }
  }, 20_000);
});

describe('LlmGateway real harness shutdown', () => {
  test('repeated gateway shutdown escalates SIGTERM-ignoring children, leaves no live children or owned timers and closes subscriptions', async () => {
    const cycles = 2;
    const port = new ObservedPort();
    const scheduler = new TrackingScheduler();
    const tracker = trackGlobalTimers();
    const pids: number[] = [];
    const gateways: { gateway: LlmGateway; dir: string }[] = [];
    try {
      for (let cycle = 1; cycle <= cycles; cycle += 1) {
        const ready = createDeferred<void>();
        const termObserved = createDeferred<void>();
        let stderrBuffer = '';
        port.onStderr = (text) => {
          stderrBuffer += text;
          if (stderrBuffer.includes('sigterm-observed')) termObserved.resolve();
        };
        const adapter = createFixtureAdapter(() => ready.resolve());
        const env = await setupGatewayFixture(adapter, port, scheduler);
        gateways.push({ gateway: env.gateway, dir: env.dir });
        const submitted = await env.gateway.submitTask('caller', submitRequest(Date.now()));
        await withWatchdog(ready.promise, `cycle ${cycle}: child readiness event`);
        const spawn = port.spawns.at(-1);
        const pid = spawn?.pid;
        expect(pid, `cycle ${cycle}: fixture pid`).toBeTypeOf('number');
        if (spawn === undefined || pid === undefined) continue;
        pids.push(pid);
        expect(isProcessAlive(pid), `cycle ${cycle}: child alive after readiness`).toBe(true);
        const listenerEvents: unknown[] = [];
        const unsubscribe = env.gateway.subscribeTaskEvents(submitted.taskId, 'caller', (event) =>
          listenerEvents.push(event),
        );

        const shutdownPromise = env.gateway.shutdown();
        await withWatchdog(termObserved.promise, `cycle ${cycle}: child observing SIGTERM`);
        await withWatchdog(shutdownPromise, `cycle ${cycle}: gateway shutdown completion`);

        expect(
          port.kills.filter((kill) => kill.pid === -pid).map((kill) => kill.signal),
          `cycle ${cycle}: gateway escalated SIGTERM to SIGKILL before shutdown resolved`,
        ).toEqual(['SIGTERM', 'SIGKILL']);
        expect(
          isProcessAlive(pid),
          `cycle ${cycle}: child ${pid} alive after gateway shutdown resolved`,
        ).toBe(false);
        const exit = await withWatchdog(spawn.exit, `cycle ${cycle}: child reaping barrier`);
        expect(exit).toEqual({ code: null, signal: 'SIGKILL' });
        expect(scheduler.size, `cycle ${cycle}: gateway scheduler timers cleared`).toBe(0);
        expect(scheduler.delays(), `cycle ${cycle}: remaining scheduler delays`).toEqual([]);
        expect(tracker.pending(), `cycle ${cycle}: harness timers cleared`).toEqual([]);

        const record = env.taskStore.get(submitted.taskId);
        expect(record?.status).toBe('cancelled');
        expect(record?.result).toBeNull();
        expect(env.workspaces.listHandles()).toHaveLength(0);
        unsubscribe();
        const eventsAtShutdown = listenerEvents.length;
        expect(eventsAtShutdown).toBeGreaterThan(0);
        expect(
          () => env.gateway.subscribeTaskEvents(submitted.taskId, 'caller', () => undefined),
          `cycle ${cycle}: subscriptions closed after shutdown`,
        ).toThrowError(expect.objectContaining({ code: 'llm_cancelled' }));
        expect(listenerEvents.at(-1)).toMatchObject({ kind: 'finished', status: 'cancelled' });
        expect(listenerEvents).toHaveLength(eventsAtShutdown);
        await rm(env.dir, { recursive: true, force: true });
        gateways.splice(
          gateways.findIndex((entry) => entry.dir === env.dir),
          1,
        );
      }
      expect(pids.filter(isProcessAlive), 'no residual live fixture children').toEqual([]);
    } finally {
      for (const entry of gateways) {
        await withWatchdog(
          entry.gateway.shutdown().catch(() => undefined),
          `cleanup gateway shutdown for ${entry.dir}`,
        ).catch(() => undefined);
        await withWatchdog(
          rm(entry.dir, { recursive: true, force: true }),
          `cleanup removing ${entry.dir}`,
        ).catch(() => undefined);
      }
      await reapRemainingChildren(port);
      scheduler.clearAll();
      tracker.restore();
      tracker.clearPending();
    }
  }, 20_000);
});
