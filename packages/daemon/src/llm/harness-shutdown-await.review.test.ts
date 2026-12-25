import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type {
  JsonSchema,
  ProviderCapabilities,
  RoutingConfig,
  TaskSubmitRequest,
} from '@ophinion/protocol/llm';
import { LlmGateway } from './gateway.js';
import { GrantStore } from './grants.js';
import { ProviderRegistry } from './registry.js';
import { TaskStore } from './task-store.js';
import type { TaskQueueScheduler } from './task-queue.js';
import { ToolRegistry } from './tools.js';
import { WorkspaceManager } from './workspace.js';
import {
  emptyTaskUsage,
  type HarnessAdapter,
  type HarnessAdapterRunResult,
  type HarnessChild,
  type HarnessReadable,
  type HarnessRunDeps,
  type HarnessRunTask,
  type ProcessPort,
  type ProcessSpawnOptions,
} from './providers/harness-process.js';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const KILL_GRACE_MS = 25;

const CAPS: ProviderCapabilities = {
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

const schema: JsonSchema = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

class ManualScheduler implements TaskQueueScheduler {
  private readonly timers = new Map<number, { callback: () => void; delayMs: number }>();
  private nextId = 1;

  get size(): number {
    return this.timers.size;
  }

  delays(): number[] {
    return [...this.timers.values()].map((timer) => timer.delayMs);
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  runMin(): number | null {
    let bestId: number | null = null;
    let bestDelay = Number.POSITIVE_INFINITY;
    for (const [id, timer] of this.timers) {
      if (timer.delayMs < bestDelay) {
        bestId = id;
        bestDelay = timer.delayMs;
      }
    }
    if (bestId === null) return null;
    const timer = this.timers.get(bestId);
    this.timers.delete(bestId);
    timer?.callback();
    return bestDelay;
  }
}

class FakeReadable implements HarnessReadable {
  onData(): () => void {
    return () => undefined;
  }
}

class FakeChild implements HarnessChild {
  readonly stdin = null;
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  exited = false;
  private readonly exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();

  constructor(readonly pid: number) {}

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onError(): () => void {
    return () => undefined;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.exit(null, signal);
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exitListeners]) listener(code, signal);
  }
}

class ControlledPort implements ProcessPort {
  platform: NodeJS.Platform = 'linux';
  ignoreTerm = false;
  ignoreKill = false;
  readonly spawns: { child: FakeChild; pid: number }[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  private nextPid = 4000;

  spawn(): HarnessChild {
    const child = new FakeChild(this.nextPid);
    this.nextPid += 1;
    this.spawns.push({ child, pid: child.pid });
    return child;
  }

  kill(pid: number, signal: NodeJS.Signals | 0): boolean {
    this.kills.push({ pid, signal });
    const child = this.spawns.find((spawn) => spawn.pid === Math.abs(pid))?.child;
    if (!child || child.exited || signal === 0) return false;
    if (signal === 'SIGTERM' && this.ignoreTerm) return true;
    if (signal === 'SIGKILL' && this.ignoreKill) return true;
    child.exit(null, signal);
    return true;
  }
}

function completedResult(text: string): HarnessAdapterRunResult {
  return {
    ok: true,
    events: [],
    eventsTruncated: false,
    droppedEvents: 0,
    toolCallCount: 0,
    final: { text },
    usage: emptyTaskUsage(),
    error: null,
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    exitSignal: null,
    cleanup: {
      spawned: false,
      alreadyExited: false,
      gracefulKillSent: false,
      forcedKillSent: false,
      killAttempts: 0,
      errors: [],
    },
    stderrTail: '',
    stdoutTail: '',
    durationMs: 0,
  };
}

function testAdapter(
  run: (task: HarnessRunTask, deps: HarnessRunDeps) => Promise<HarnessAdapterRunResult>,
): HarnessAdapter {
  return {
    type: 'test-harness',
    capabilities: () => CAPS,
    probe: async () => ({ status: { state: 'ready' }, capabilities: CAPS }),
    buildInvocation: () => {
      throw new Error('not used');
    },
    run: (task, deps = {}) => run(task, deps),
  };
}

function waitForChild(port: ProcessPort, task: HarnessRunTask): Promise<HarnessAdapterRunResult> {
  const child = port.spawn('fixture', [], {
    stdio: 'pipe',
    detached: true,
    shell: false,
  } satisfies ProcessSpawnOptions);
  const pid = child.pid;
  if (pid !== undefined && task.signal !== undefined) {
    task.signal.addEventListener('abort', () => {
      port.kill(-pid, 'SIGTERM');
    });
  }
  return new Promise<HarnessAdapterRunResult>((resolve) => {
    child.onExit(() => resolve(completedResult('done')));
  });
}

function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await flushMicrotasks();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function submitRequest(extra: Partial<TaskSubmitRequest> = {}): TaskSubmitRequest {
  return {
    idempotencyKey: 'review-harness-shutdown',
    purpose: 'chat',
    messages: [{ role: 'user', content: 'fixture prompt' }],
    budget: { maxWallMs: 60_000 },
    deadlineAt: new Date(NOW + 60_000).toISOString(),
    ...extra,
  };
}

interface Fixture {
  gateway: LlmGateway;
  workspaces: WorkspaceManager;
  taskStore: TaskStore;
  errors: string[];
  cleanup: () => Promise<void>;
}

async function setupGateway(
  adapter: HarnessAdapter,
  port: ProcessPort,
  scheduler: ManualScheduler,
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-harness-review-'));
  const clock = (): number => NOW;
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
  const registry = new ProviderRegistry({ now: () => new Date(NOW), reportError: () => undefined });
  registry.register({
    type: 'test-harness',
    label: 'Test harness',
    configFields: [],
    createAdapter: () => ({
      capabilities: () => CAPS,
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
  const errors: string[] = [];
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
    harnessRunDeps: { port, killGraceMs: KILL_GRACE_MS },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    onError: (_error, context) => errors.push(context.operation),
    permissionTimeoutMs: 5_000,
  });
  return {
    gateway,
    workspaces,
    taskStore,
    errors,
    cleanup: async () => {
      const stopping = gateway.shutdown();
      while (scheduler.size > 0) scheduler.runMin();
      await stopping;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('harness lifecycle and failed-attempt accounting', () => {
  test('shutdown waits for forced-kill exit and suppresses duplicate adapter SIGTERM', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    const scheduler = new ManualScheduler();
    const env = await setupGateway(
      testAdapter(async (task, deps) => waitForChild(deps.port as ProcessPort, task)),
      port,
      scheduler,
    );
    try {
      await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length === 1, 'harness spawn');
      const shutdown = env.gateway.shutdown();
      let resolved = false;
      void shutdown.then(() => {
        resolved = true;
      });
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGTERM'), 'SIGTERM');
      expect(resolved).toBe(false);
      expect(scheduler.delays()).toContain(KILL_GRACE_MS);
      expect(scheduler.runMin()).toBe(KILL_GRACE_MS);
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGKILL'), 'SIGKILL');
      await shutdown;
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(port.spawns[0]?.child.exited).toBe(true);
      expect(scheduler.size).toBe(0);
      expect(env.workspaces.listHandles()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  test('shutdown awaits a child cancelled before shutdown until escalation exits it', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    const scheduler = new ManualScheduler();
    const env = await setupGateway(
      testAdapter(async (task, deps) => waitForChild(deps.port as ProcessPort, task)),
      port,
      scheduler,
    );
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length === 1, 'harness spawn');
      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      expect(scheduler.delays()).toContain(KILL_GRACE_MS);
      const shutdown = env.gateway.shutdown();
      let resolved = false;
      void shutdown.then(() => {
        resolved = true;
      });
      await flushMicrotasks();
      expect(resolved).toBe(false);
      expect(scheduler.runMin()).toBe(KILL_GRACE_MS);
      await shutdown;
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(port.spawns[0]?.child.exited).toBe(true);
      expect(env.workspaces.listHandles()).toHaveLength(0);
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('cancelled');
    } finally {
      await env.cleanup();
    }
  });

  test('cancellation during structured repair tracks and exits the repair child', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    const scheduler = new ManualScheduler();
    let calls = 0;
    const env = await setupGateway(
      testAdapter(async (task, deps) => {
        calls += 1;
        if (calls === 1) return completedResult('not-json');
        return waitForChild(deps.port as ProcessPort, task);
      }),
      port,
      scheduler,
    );
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ responseSchema: schema }),
      );
      await waitFor(() => port.spawns.length === 1, 'repair child spawn');
      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      const shutdown = env.gateway.shutdown();
      let resolved = false;
      void shutdown.then(() => {
        resolved = true;
      });
      await flushMicrotasks();
      expect(resolved).toBe(false);
      expect(scheduler.runMin()).toBe(KILL_GRACE_MS);
      await shutdown;
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(port.spawns[0]?.child.exited).toBe(true);
      expect(scheduler.size).toBe(0);
      expect(env.workspaces.listHandles()).toHaveLength(0);
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('cancelled');
    } finally {
      await env.cleanup();
    }
  });

  test('bounded watchdog releases shutdown when a child never reports exit after SIGKILL', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    port.ignoreKill = true;
    const scheduler = new ManualScheduler();
    const env = await setupGateway(
      testAdapter(async (task, deps) => waitForChild(deps.port as ProcessPort, task)),
      port,
      scheduler,
    );
    try {
      await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length === 1, 'harness spawn');
      const shutdown = env.gateway.shutdown();
      let resolved = false;
      void shutdown.then(() => {
        resolved = true;
      });
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGTERM'), 'SIGTERM');
      expect(scheduler.runMin()).toBe(KILL_GRACE_MS);
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGKILL'), 'SIGKILL');
      expect(scheduler.delays().length).toBeGreaterThan(0);
      expect(scheduler.delays().every((delay) => delay === 2000)).toBe(true);
      await flushMicrotasks();
      expect(resolved).toBe(false);
      while (!resolved && scheduler.size > 0) {
        expect(scheduler.runMin()).toBe(2000);
        await flushMicrotasks();
      }
      await shutdown;
      expect(resolved).toBe(true);
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(scheduler.size).toBe(0);
      expect(env.errors).toContain('harness-exit-watchdog');
      expect(env.workspaces.listHandles()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps harness tool audit metadata and settles usage when the budget is exceeded', async () => {
    const port = new ControlledPort();
    const scheduler = new ManualScheduler();
    const env = await setupGateway(
      testAdapter(async () => ({
        ...completedResult('done'),
        events: [
          {
            type: 'tool_call_started',
            callId: 'call-1',
            name: 'Read',
            source: { kind: 'harness' },
            category: 'other',
          },
          {
            type: 'tool_call_finished',
            callId: 'call-1',
            name: 'Read',
            source: { kind: 'harness' },
            category: 'other',
            durationMs: 5,
            status: 'succeeded',
          },
        ],
        toolCallCount: 1,
        usage: {
          inputTokens: 1,
          outputTokens: 10,
          totalTokens: 11,
          costUsd: null,
          costKnown: false,
        },
      })),
      port,
      scheduler,
    );
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 60_000, maxOutputTokens: 5 } }),
      );
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'failed',
        'budget failure',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(record.usage).toMatchObject({ outputTokens: 10 });
      expect(record.toolCalls).toMatchObject({
        total: 1,
        events: [
          {
            callId: 'call-1',
            name: 'Read',
            status: 'succeeded',
          },
        ],
      });
      expect(env.taskStore.usageLedger.period(NOW).unknownCostCalls).toBe(1);
    } finally {
      await env.cleanup();
    }
  });
});
