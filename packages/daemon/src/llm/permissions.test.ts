import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  LLM_PERMISSION_PREVIEW_MAX_LENGTH,
  LLM_TOOL_DENY_MESSAGE_MAX_LENGTH,
  type PermissionRequest,
  type ToolPolicy,
  type ToolRef,
  type ToolSourceRef,
} from '@ophinion/protocol/llm';
import {
  denyMessageFor,
  isValidToolPolicyShape,
  isValidToolRef,
  PermissionEngine,
  sanitizeArgumentsPreview,
  toolRefKey,
  type PermissionDecision,
  type PermissionEngineOptions,
  type PermissionEvent,
  type PermissionLogEntry,
  type PermissionTimers,
} from './permissions.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-permissions-'));
  tempDirs.push(dir);
  return dir;
}

interface Harness {
  engine: PermissionEngine;
  events: PermissionEvent[];
  logs: PermissionLogEntry[];
  errors: unknown[];
  advance(ms: number): void;
  pendingTimers(): number;
  setNow(ms: number): void;
}

function createHarness(
  options: PermissionEngineOptions & {
    startMs?: number;
    permissionTimeoutMs?: number;
  } = {},
): Harness {
  let nowMs = options.startMs ?? 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { atMs: number; callback: () => void }>();
  const fakeTimers: PermissionTimers = {
    setTimeout(callback, delayMs) {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, { atMs: nowMs + delayMs, callback });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  const events: PermissionEvent[] = [];
  const logs: PermissionLogEntry[] = [];
  const errors: unknown[] = [];
  let nextRequestId = 1;
  const engine = new PermissionEngine({
    clock: () => nowMs,
    timers: fakeTimers,
    idFactory: () => `req-${nextRequestId++}`,
    permissionTimeoutMs: options.permissionTimeoutMs ?? 1000,
    ...options,
    onEvent: (event) => {
      events.push(event);
      if (event.kind === 'log') logs.push(event.entry);
      options.onEvent?.(event);
    },
    onError: (error) => {
      errors.push(error);
      options.onError?.(error);
    },
  });
  return {
    engine,
    events,
    logs,
    errors,
    advance(ms: number) {
      const target = nowMs + ms;
      for (;;) {
        let next: { id: number; atMs: number; callback: () => void } | undefined;
        for (const [id, timer] of timers) {
          if (timer.atMs > target) continue;
          if (next === undefined || timer.atMs < next.atMs) {
            next = { id, atMs: timer.atMs, callback: timer.callback };
          }
        }
        if (next === undefined) break;
        nowMs = next.atMs;
        timers.delete(next.id);
        next.callback();
      }
      nowMs = target;
    },
    pendingTimers() {
      return timers.size;
    },
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

const askPolicy = (patch: Partial<ToolPolicy> = {}): ToolPolicy => ({
  preapproved: [],
  unmatched: 'ask',
  ...patch,
});

const denyPolicy = (patch: Partial<ToolPolicy> = {}): ToolPolicy => ({
  preapproved: [],
  unmatched: 'deny',
  ...patch,
});

const coreSource: ToolSourceRef = { kind: 'core' };
const mcpSource: ToolSourceRef = { kind: 'mcp', serverId: 'browser' };

function tool(name: string): ToolRef {
  return { kind: 'tool', name };
}

function mcpTool(server: string, name: string): ToolRef {
  return { kind: 'mcp', server, tool: name };
}

function authorizeContext(
  patch: Partial<Parameters<PermissionEngine['authorize']>[0]> = {},
): Parameters<PermissionEngine['authorize']>[0] {
  return {
    taskId: 'task-1',
    callerId: 'caller-1',
    routeKey: 'default',
    source: coreSource,
    tool: tool('web_search'),
    category: 'web',
    policy: denyPolicy(),
    ...patch,
  };
}

async function waitForPending(engine: PermissionEngine, count = 1): Promise<void> {
  for (let i = 0; i < 10 && engine.pendingCount() < count; i += 1) {
    await Promise.resolve();
  }
  expect(engine.pendingCount()).toBe(count);
}

describe('tool policy validation and preapprovals', () => {
  test('validates policy shape and tool references', () => {
    expect(isValidToolRef(tool('web_search'))).toBe(true);
    expect(isValidToolRef(mcpTool('browser', 'click'))).toBe(true);
    expect(isValidToolRef({ kind: 'tool', name: '' })).toBe(false);
    expect(isValidToolRef({ kind: 'mcp', server: '', tool: 'click' })).toBe(false);
    expect(isValidToolRef({ kind: 'other' })).toBe(false);
    expect(isValidToolRef(null)).toBe(false);
    expect(isValidToolPolicyShape(askPolicy())).toBe(true);
    expect(isValidToolPolicyShape({ ...askPolicy(), unmatched: 'allow' })).toBe(false);
    expect(isValidToolPolicyShape({ ...askPolicy(), preapproved: 'web_search' })).toBe(false);
    expect(
      isValidToolPolicyShape({
        ...askPolicy(),
        preapproved: [{ kind: 'tool', name: 'x' }],
      }),
    ).toBe(true);
    expect(
      isValidToolPolicyShape({
        ...askPolicy(),
        preapproved: Array.from({ length: 129 }, (_, index) => tool(`t${index}`)),
      }),
    ).toBe(false);
    expect(isValidToolPolicyShape({ ...askPolicy(), denyMessage: 'x'.repeat(513) })).toBe(false);
    expect(isValidToolPolicyShape({ ...askPolicy(), web: 'yes' })).toBe(false);
    expect(isValidToolPolicyShape({ ...askPolicy(), harnessTier: 'root' })).toBe(false);
    expect(toolRefKey(mcpTool('a', 'b'))).not.toBe(toolRefKey(mcpTool('a', 'c')));
  });

  test('preapproved plain and MCP refs execute without creating a request', async () => {
    const { engine, events } = createHarness();
    const plainPolicy = askPolicy({ preapproved: [tool('web_search')] });
    expect(await engine.authorize(authorizeContext({ policy: plainPolicy }))).toEqual({
      decision: 'allow',
      scope: 'once',
      via: 'preapproved',
    });
    const mcpPolicy = askPolicy({ preapproved: [mcpTool('browser', 'click')] });
    expect(
      await engine.authorize(
        authorizeContext({
          source: mcpSource,
          tool: mcpTool('browser', 'click'),
          policy: mcpPolicy,
          category: 'mcp',
        }),
      ),
    ).toEqual({ decision: 'allow', scope: 'once', via: 'preapproved' });
    expect(engine.pendingCount()).toBe(0);
    expect(events.filter((event) => event.kind === 'request_created')).toHaveLength(0);
    expect(
      engine.isPreapproved({ taskId: 'task-1', tool: tool('web_search'), policy: plainPolicy }),
    ).toBe(true);
    expect(
      engine.isPreapproved({ taskId: 'task-1', tool: tool('other'), policy: plainPolicy }),
    ).toBe(false);
  });

  test('unmatched deny returns a non-blank message immediately', async () => {
    const { engine, events } = createHarness();
    const defaultDecision = await engine.authorize(authorizeContext({ policy: denyPolicy() }));
    expect(defaultDecision.decision).toBe('deny');
    if (defaultDecision.decision === 'deny') {
      expect(defaultDecision.reason).toBe('policy');
      expect(defaultDecision.message.trim().length).toBeGreaterThan(0);
    }
    const configured = await engine.authorize(
      authorizeContext({ policy: denyPolicy({ denyMessage: 'Not allowed here' }) }),
    );
    expect(configured).toMatchObject({
      decision: 'deny',
      reason: 'policy',
      message: 'Not allowed here',
    });
    const blank = await engine.authorize(
      authorizeContext({ policy: denyPolicy({ denyMessage: '   ' }) }),
    );
    expect(blank.decision).toBe('deny');
    if (blank.decision === 'deny') expect(blank.message.trim().length).toBeGreaterThan(0);
    const longMessage = 'x'.repeat(LLM_TOOL_DENY_MESSAGE_MAX_LENGTH + 100);
    const truncated = denyMessageFor(denyPolicy({ denyMessage: longMessage }), tool('x'));
    expect(truncated).toHaveLength(LLM_TOOL_DENY_MESSAGE_MAX_LENGTH);

    const unattended = await engine.authorize(
      authorizeContext({ policy: askPolicy(), unattended: true }),
    );
    expect(unattended.decision).toBe('deny');
    if (unattended.decision === 'deny') {
      expect(unattended.reason).toBe('unattended');
      expect(unattended.message.trim().length).toBeGreaterThan(0);
    }
    expect(engine.pendingCount()).toBe(0);
    expect(events.filter((event) => event.kind === 'request_created')).toHaveLength(0);
  });

  test('malformed policy is denied without a pending request', async () => {
    const { engine } = createHarness();
    const decision = await engine.authorize(
      authorizeContext({
        policy: { preapproved: [], unmatched: 'maybe' } as unknown as ToolPolicy,
      }),
    );
    expect(decision.decision).toBe('deny');
    if (decision.decision === 'deny') expect(decision.message.trim().length).toBeGreaterThan(0);
    expect(engine.pendingCount()).toBe(0);
  });
});

describe('ask flow, responses and scopes', () => {
  test('ask pauses in awaiting_permission and allow-once resumes the task', async () => {
    const { engine, events, logs, pendingTimers } = createHarness();
    const promise = engine.authorize(
      authorizeContext({
        wireName: 'web_search',
        arguments: { query: 'hello', apiKey: 'secret-value' },
        policy: askPolicy(),
      }),
    );
    await waitForPending(engine);
    expect(pendingTimers()).toBe(1);
    expect(events).toContainEqual({
      kind: 'task_state',
      taskId: 'task-1',
      state: 'awaiting_permission',
    });
    const request = engine.listPending()[0] as PermissionRequest;
    expect(request).toMatchObject({
      id: 'req-1',
      taskId: 'task-1',
      callerId: 'caller-1',
      source: 'core',
      tool: tool('web_search'),
      wireName: 'web_search',
      category: 'web',
      actions: ['allow', 'deny'],
    });
    expect(request.argumentsPreview).toContain('hello');
    expect(request.argumentsPreview).not.toContain('secret-value');
    expect(request.argumentsPreview).toContain('[redacted]');
    expect(JSON.parse(JSON.stringify(request))).not.toHaveProperty('secret');
    expect(JSON.stringify(request)).not.toContain('secret-value');

    const response = engine.respond({ requestId: request.id, decision: 'allow' });
    expect(response).toMatchObject({ ok: true, decision: 'allow', scope: 'once' });
    const decision = await promise;
    expect(decision).toMatchObject({ decision: 'allow', via: 'user', scope: 'once' });
    expect(engine.pendingCount()).toBe(0);
    expect(pendingTimers()).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: 'request_resolved' });
    expect(events).toContainEqual({ kind: 'task_state', taskId: 'task-1', state: 'running' });
    expect(logs.map((log) => log.event)).toEqual(['permission_requested', 'permission_allowed']);
    expect(JSON.stringify(logs)).not.toContain('secret-value');
    expect(JSON.stringify(logs)).not.toContain('argumentsPreview');
  });

  test('deny returns the message to the model and defaults blank messages', async () => {
    const { engine } = createHarness();
    const first = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    const firstRequest = engine.listPending()[0] as PermissionRequest;
    expect(
      engine.respond({ requestId: firstRequest.id, decision: 'deny', message: 'User refused' }),
    ).toMatchObject({ ok: true, decision: 'deny', message: 'User refused' });
    expect(await first).toMatchObject({
      decision: 'deny',
      reason: 'user',
      message: 'User refused',
    });

    const second = engine.authorize(
      authorizeContext({ policy: askPolicy(), tool: tool('other_tool') }),
    );
    await waitForPending(engine);
    const secondRequest = engine.listPending()[0] as PermissionRequest;
    expect(
      engine.respond({ requestId: secondRequest.id, decision: 'deny', message: '   ' }),
    ).toMatchObject({ ok: true, decision: 'deny', message: 'Permission denied' });
    const decision = await second;
    expect(decision.decision).toBe('deny');
    if (decision.decision === 'deny') {
      expect(decision.reason).toBe('user');
      expect(decision.message.trim().length).toBeGreaterThan(0);
    }
  });

  test('allow scope task preapproves subsequent calls in the same task only', async () => {
    const { engine } = createHarness();
    const first = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    const request = engine.listPending()[0] as PermissionRequest;
    expect(
      engine.respond({ requestId: request.id, decision: 'allow', scope: 'task' }),
    ).toMatchObject({ ok: true, scope: 'task' });
    await first;

    expect(await engine.authorize(authorizeContext({ policy: askPolicy() }))).toMatchObject({
      decision: 'allow',
      via: 'task_preapproval',
      scope: 'task',
    });
    const otherTool = engine.authorize(
      authorizeContext({ tool: tool('web_read'), policy: askPolicy() }),
    );
    await waitForPending(engine);
    engine.respond({ requestId: 'req-2', decision: 'allow' });
    await otherTool;

    const otherTask = engine.authorize(authorizeContext({ taskId: 'task-2', policy: askPolicy() }));
    await waitForPending(engine);
    engine.respond({ requestId: 'req-3', decision: 'allow' });
    await otherTask;

    engine.releaseTask('task-1');
    const afterRelease = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    engine.respond({ requestId: 'req-4', decision: 'deny' });
    await afterRelease;
  });

  test('allow scope route preapproves other tasks on the route and persists across restart', async () => {
    const dataDir = await makeTempDir();
    const firstHarness = createHarness({ dataDir });
    const first = firstHarness.engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(firstHarness.engine);
    const request = firstHarness.engine.listPending()[0] as PermissionRequest;
    expect(
      firstHarness.engine.respond({ requestId: request.id, decision: 'allow', scope: 'route' }),
    ).toMatchObject({ ok: true, scope: 'route' });
    await first;
    await firstHarness.engine.flush();

    expect(
      await firstHarness.engine.authorize(
        authorizeContext({ taskId: 'task-2', policy: askPolicy() }),
      ),
    ).toMatchObject({ decision: 'allow', via: 'route_preapproval', scope: 'route' });

    const raw = await readFile(join(dataDir, 'llm', 'permissions.json'), 'utf8');
    expect(raw).toContain('default');
    const restarted = createHarness({ dataDir });
    const loaded = await restarted.engine.load();
    expect(loaded.interruptedTaskIds).toEqual([]);
    expect(
      await restarted.engine.authorize(authorizeContext({ taskId: 'task-3', policy: askPolicy() })),
    ).toMatchObject({ decision: 'allow', via: 'route_preapproval', scope: 'route' });
  });

  test('route scope without a route key is rejected without settling the request', async () => {
    const { engine } = createHarness();
    const promise = engine.authorize(
      authorizeContext({ routeKey: undefined, policy: askPolicy() }),
    );
    await waitForPending(engine);
    expect(engine.respond({ requestId: 'req-1', decision: 'allow', scope: 'route' })).toMatchObject(
      { ok: false, code: 'invalid_request' },
    );
    expect(engine.pendingCount()).toBe(1);
    expect(engine.respond({ requestId: 'req-1', decision: 'deny' })).toMatchObject({ ok: true });
    await promise;
  });

  test('two clients see the request and only the first response settles it', async () => {
    const { engine, events } = createHarness();
    const clientA: PermissionEvent[] = [];
    const clientB: PermissionEvent[] = [];
    engine.subscribe((event) => clientA.push(event));
    engine.subscribe((event) => clientB.push(event));
    const promise = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    expect(engine.listPending()).toHaveLength(1);
    const seenByB = engine.getPending('req-1');
    expect(seenByB?.tool).toEqual(tool('web_search'));

    expect(
      engine.respond({ requestId: 'req-1', decision: 'allow' }, { callerId: 'intruder' }),
    ).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    expect(engine.pendingCount()).toBe(1);

    expect(
      engine.respond({ requestId: 'req-1', decision: 'allow' }, { callerId: 'caller-1' }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      engine.respond({ requestId: 'req-1', decision: 'deny' }, { callerId: 'caller-1' }),
    ).toMatchObject({ ok: false, code: 'not_found' });
    expect(await promise).toMatchObject({ decision: 'allow' });
    expect(events.filter((event) => event.kind === 'request_resolved')).toHaveLength(1);
    expect(clientA.filter((event) => event.kind === 'request_resolved')).toHaveLength(1);
    expect(clientB.filter((event) => event.kind === 'request_resolved')).toHaveLength(1);
  });

  test('listPending and getPending return copies', async () => {
    const { engine } = createHarness();
    const promise = engine.authorize(
      authorizeContext({ policy: askPolicy(), tool: mcpTool('srv', 't') }),
    );
    await waitForPending(engine);
    const copy = engine.getPending('req-1') as PermissionRequest;
    copy.actions.push('deny');
    copy.tool = tool('mutated');
    expect(engine.getPending('req-1')?.tool).toEqual(mcpTool('srv', 't'));
    expect(engine.listPending()[0]?.actions).toEqual(['allow', 'deny']);
    engine.respond({ requestId: 'req-1', decision: 'deny' });
    await promise;
  });
});

describe('bounds, timeouts, cancellation and restart', () => {
  test('default per-task concurrency allows one pending request and reports limit', async () => {
    const { engine } = createHarness();
    const first = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    const second = await engine.authorize(
      authorizeContext({ policy: askPolicy(), tool: tool('web_read') }),
    );
    expect(second).toMatchObject({ decision: 'deny', reason: 'limit' });
    if (second.decision === 'deny') expect(second.message.trim().length).toBeGreaterThan(0);
    expect(engine.pendingCount()).toBe(1);

    engine.respond({ requestId: 'req-1', decision: 'allow' });
    await first;
    expect(engine.pendingCount()).toBe(0);
  });

  test('per-task and global pending caps are bounded', async () => {
    const perTask = createHarness({ maxConcurrentPerTask: 4, maxPendingPerTask: 4 });
    const perTaskPromises: Promise<PermissionDecision>[] = [];
    for (let index = 0; index < 4; index += 1) {
      perTaskPromises.push(
        perTask.engine.authorize(
          authorizeContext({ policy: askPolicy(), tool: tool(`tool-${index}`) }),
        ),
      );
    }
    await waitForPending(perTask.engine, 4);
    const fifth = await perTask.engine.authorize(
      authorizeContext({ policy: askPolicy(), tool: tool('tool-5') }),
    );
    expect(fifth).toMatchObject({ decision: 'deny', reason: 'limit' });
    expect(perTask.engine.taskPendingCount('task-1')).toBe(4);
    await perTask.engine.shutdown();
    for (const promise of perTaskPromises) {
      expect((await promise).decision).toBe('deny');
    }

    const global = createHarness({
      maxPendingGlobal: 2,
      maxPendingPerTask: 4,
      maxConcurrentPerTask: 4,
    });
    const one = global.engine.authorize(authorizeContext({ taskId: 't1', policy: askPolicy() }));
    const two = global.engine.authorize(authorizeContext({ taskId: 't2', policy: askPolicy() }));
    await waitForPending(global.engine, 2);
    const three = await global.engine.authorize(
      authorizeContext({ taskId: 't3', policy: askPolicy() }),
    );
    expect(three).toMatchObject({ decision: 'deny', reason: 'limit' });
    expect(global.engine.pendingCount()).toBe(2);
    await global.engine.shutdown();
    await Promise.all([one, two]);
  });

  test('permission timeout resolves a pending ask with an explicit timeout', async () => {
    const harness = createHarness({ permissionTimeoutMs: 1000 });
    const { engine, logs, events, pendingTimers } = harness;
    const promise = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    const request = engine.listPending()[0] as PermissionRequest;
    expect(Date.parse(request.expiresAt) - Date.parse(request.createdAt)).toBe(1000);
    engine.respond({ requestId: 'req-1', decision: 'allow' });
    expect(await promise).toMatchObject({ decision: 'allow' });
    expect(pendingTimers()).toBe(0);

    const timedOut = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    harness.advance(999);
    expect(engine.pendingCount()).toBe(1);
    harness.advance(1);
    const decision = await timedOut;
    expect(decision).toMatchObject({ decision: 'deny', reason: 'permission_timeout' });
    if (decision.decision === 'deny') expect(decision.message.trim().length).toBeGreaterThan(0);
    expect(engine.pendingCount()).toBe(0);
    expect(logs.at(-1)?.event).toBe('permission_timeout');
    expect(events.at(-1)).toMatchObject({ kind: 'request_resolved' });
    harness.advance(5000);
    expect(engine.pendingCount()).toBe(0);
  });

  test('task deadline bounds the wait and already-expired deadlines deny immediately', async () => {
    const harness = createHarness({ permissionTimeoutMs: 5000 });
    const { engine, logs } = harness;
    const start = Date.parse(new Date(1_700_000_000_000).toISOString());
    const deadlinePromise = engine.authorize(
      authorizeContext({ policy: askPolicy(), deadlineAtMs: start + 300 }),
    );
    await waitForPending(engine);
    const request = engine.listPending()[0] as PermissionRequest;
    expect(request.expiresAt).toBe(new Date(start + 300).toISOString());
    harness.advance(300);
    expect(await deadlinePromise).toMatchObject({ decision: 'deny', reason: 'deadline' });
    expect(logs.at(-1)?.event).toBe('permission_timeout');

    const expired = await engine.authorize(
      authorizeContext({ policy: askPolicy(), deadlineAtMs: start + 300 }),
    );
    expect(expired).toMatchObject({ decision: 'deny', reason: 'deadline' });
    expect(engine.pendingCount()).toBe(0);
  });

  test('cancelTask cancels pending waits with the requested outcome and clears task preapprovals', async () => {
    const { engine } = createHarness({ maxConcurrentPerTask: 2 });
    const first = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    engine.respond({ requestId: 'req-1', decision: 'allow', scope: 'task' });
    await first;
    expect(await engine.authorize(authorizeContext({ policy: askPolicy() }))).toMatchObject({
      decision: 'allow',
      via: 'task_preapproval',
    });

    const second = engine.authorize(
      authorizeContext({ policy: askPolicy(), tool: tool('web_read') }),
    );
    await waitForPending(engine);
    expect(engine.cancelTask('task-1', 'cancelled')).toBe(1);
    expect(await second).toMatchObject({ decision: 'deny', reason: 'cancelled' });
    expect(engine.pendingCount()).toBe(0);
    expect(engine.cancelTask('task-1')).toBe(0);

    const afterCancel = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    expect(engine.cancelRequest('req-3', 'deadline')).toBe(true);
    expect(await afterCancel).toMatchObject({ decision: 'deny', reason: 'deadline' });
    expect(engine.cancelRequest('req-3', 'deadline')).toBe(false);
  });

  test('abort signal cancels a pending permission wait', async () => {
    const { engine } = createHarness();
    const controller = new AbortController();
    const promise = engine.authorize(
      authorizeContext({ policy: askPolicy(), signal: controller.signal }),
    );
    await waitForPending(engine);
    controller.abort();
    expect(await promise).toMatchObject({ decision: 'deny', reason: 'cancelled' });
    expect(engine.pendingCount()).toBe(0);
    controller.abort();
    expect(engine.pendingCount()).toBe(0);
  });

  test('shutdown releases all pending requests and task preapprovals', async () => {
    const { engine, pendingTimers } = createHarness({ maxConcurrentPerTask: 2 });
    const first = engine.authorize(authorizeContext({ taskId: 't1', policy: askPolicy() }));
    const second = engine.authorize(authorizeContext({ taskId: 't2', policy: askPolicy() }));
    await waitForPending(engine, 2);
    await engine.shutdown();
    expect(await first).toMatchObject({ decision: 'deny', reason: 'cancelled' });
    expect(await second).toMatchObject({ decision: 'deny', reason: 'cancelled' });
    expect(engine.pendingCount()).toBe(0);
    expect(pendingTimers()).toBe(0);
  });

  test('restart interrupts persisted awaiting_permission tasks and never resumes them', async () => {
    const dataDir = await makeTempDir();
    const first = createHarness({ dataDir });
    const promise = first.engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(first.engine);
    await first.engine.flush();
    const pendingOnDisk = JSON.parse(
      await readFile(join(dataDir, 'llm', 'permissions.json'), 'utf8'),
    ) as { pending: PermissionRequest[] };
    expect(pendingOnDisk.pending).toHaveLength(1);

    const restarted = createHarness({ dataDir });
    const loaded = await restarted.engine.load();
    expect(loaded.interruptedTaskIds).toEqual(['task-1']);
    expect(restarted.engine.pendingCount()).toBe(0);
    expect(restarted.events.some((event) => event.kind === 'request_interrupted')).toBe(true);
    expect(restarted.logs.map((log) => log.event)).toContain('permission_interrupted');
    const afterLoad = JSON.parse(
      await readFile(join(dataDir, 'llm', 'permissions.json'), 'utf8'),
    ) as { pending: PermissionRequest[] };
    expect(afterLoad.pending).toEqual([]);

    expect(
      await restarted.engine.authorize(authorizeContext({ policy: denyPolicy() })),
    ).toMatchObject({ decision: 'deny' });
    expect(restarted.engine.pendingCount()).toBe(0);
    await first.engine.shutdown();
    expect(await promise).toMatchObject({ decision: 'deny', reason: 'cancelled' });
  });

  test('load returns no interrupted tasks when persistence is empty or missing', async () => {
    const dataDir = await makeTempDir();
    const harness = createHarness({ dataDir });
    expect(await harness.engine.load()).toEqual({ interruptedTaskIds: [] });
    await writeFile(join(dataDir, 'llm', 'permissions.json'), '{"version":2}', 'utf8').catch(
      async () => {
        await mkdir(join(dataDir, 'llm'), { recursive: true });
        await writeFile(join(dataDir, 'llm', 'permissions.json'), '{"version":2}', 'utf8');
      },
    );
    await expect(harness.engine.load()).rejects.toThrow();
  });
});

describe('privacy-safe previews, logs and error reporting', () => {
  test('sanitizeArgumentsPreview redacts sensitive keys and bounds output', () => {
    const preview = sanitizeArgumentsPreview({
      query: 'hello',
      password: 'hunter2',
      nested: {
        apiKey: 'key-value',
        Authorization: 'Bearer abc',
        access_token: 'token-secret-123',
        safe: ['ok', { clientSecret: 's' }],
      },
    });
    expect(preview.truncated).toBe(false);
    expect(preview.preview).toContain('hello');
    for (const secret of ['hunter2', 'key-value', 'Bearer abc', 'token-secret-123']) {
      expect(preview.preview).not.toContain(secret);
    }
    expect(preview.preview).toContain('[redacted]');

    const huge = sanitizeArgumentsPreview({
      value: 'x'.repeat(10_000),
      list: Array.from({ length: 1000 }, (_, index) => index),
    });
    expect(huge.truncated).toBe(true);
    expect(huge.preview.length).toBeLessThanOrEqual(LLM_PERMISSION_PREVIEW_MAX_LENGTH);

    const deep: Record<string, unknown> = {};
    let current = deep;
    for (let index = 0; index < 30; index += 1) {
      const next: Record<string, unknown> = {};
      current.next = next;
      current = next;
    }
    const deepPreview = sanitizeArgumentsPreview(deep);
    expect(deepPreview.truncated).toBe(true);
    expect(deepPreview.preview).toContain('[truncated]');

    const cyclic: Record<string, unknown> = { name: 'cycle' };
    cyclic.self = cyclic;
    const cyclicPreview = sanitizeArgumentsPreview(cyclic);
    expect(cyclicPreview.truncated).toBe(true);
    expect(cyclicPreview.preview).toContain('[circular]');
    expect(sanitizeArgumentsPreview(undefined)).toEqual({ preview: '', truncated: false });
  });

  test('pending request includes bounded sanitized preview and no raw arguments', async () => {
    const { engine, logs } = createHarness();
    const bigArguments = {
      query: 'q'.repeat(5000),
      secretToken: 'super-secret',
      nested: { items: Array.from({ length: 200 }, (_, index) => `item-${index}`) },
    };
    const promise = engine.authorize(
      authorizeContext({ policy: askPolicy(), arguments: bigArguments }),
    );
    await waitForPending(engine);
    const request = engine.listPending()[0] as PermissionRequest;
    expect(request.argumentsPreview?.length ?? 0).toBeLessThanOrEqual(
      LLM_PERMISSION_PREVIEW_MAX_LENGTH,
    );
    expect(request.argumentsTruncated).toBe(true);
    expect(JSON.stringify(request)).not.toContain('super-secret');
    expect(JSON.stringify(logs)).not.toContain('super-secret');
    expect(JSON.stringify(logs)).not.toContain('q'.repeat(100));
    expect(engine.getPending('req-1')?.argumentsPreview).toBe(request.argumentsPreview);
    engine.respond({ requestId: 'req-1', decision: 'deny', message: 'denied' });
    await promise;
    expect(logs.map((log) => log.event)).toEqual(['permission_requested', 'permission_denied']);
    for (const log of logs) {
      expect(log).toHaveProperty('tool');
      expect(log).toHaveProperty('source');
      expect(log).not.toHaveProperty('argumentsPreview');
      expect(log).not.toHaveProperty('message');
    }
  });

  test('persistence failures and listener failures are reported', async () => {
    const errors: unknown[] = [];
    const events: PermissionEvent[] = [];
    const engine = new PermissionEngine({
      store: {
        async load() {
          return undefined;
        },
        async save() {
          throw new Error('disk full');
        },
      },
      clock: () => 1_700_000_000_000,
      timers: {
        setTimeout: () => 1,
        clearTimeout: () => undefined,
      },
      idFactory: () => 'req-1',
      onError: (error) => errors.push(error),
      onEvent: () => {
        throw new Error('listener failed');
      },
    });
    engine.subscribe((event) => events.push(event));
    const promise = engine.authorize(authorizeContext({ policy: askPolicy() }));
    await waitForPending(engine);
    engine.respond({ requestId: 'req-1', decision: 'allow' });
    await promise;
    await Promise.resolve();
    expect(errors.length).toBeGreaterThan(0);
    expect(events.some((event) => event.kind === 'request_created')).toBe(true);
    await expect(engine.flush()).rejects.toThrow('disk full');
  });
});
