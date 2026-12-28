import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type {
  ChatTurn,
  ProviderCapabilities,
  ProviderConfig,
  RoutingConfig,
  TaskRecord,
  TaskSubmitRequest,
  TaskUsage,
  ToolDefinition,
} from '@ophinion/protocol/llm';
import type { TaskQueueScheduler } from './task-queue.js';
import { openDaemonDatabase } from '../database/index.js';
import { ChatSessionCoordinator } from './chat-coordinator.js';
import { ChatSessionStore, chatSessionsModule } from './chat-store.js';
import { LlmGateway, type TutorGateway } from './gateway.js';
import {
  GrantStore,
  TUTOR_DISCOVERY_TOOL_NAMES,
  TUTOR_TOOL_NAMES,
  tutorToolWireAlias,
} from './grants.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry } from './registry.js';
import { TaskContentService } from './task-content.js';
import { TaskStore } from './task-store.js';
import { ToolRegistry, type ToolRegistration } from './tools.js';
import { createLlmSyncProjections } from './sync-projection.js';
import { SyncSequencer } from '../sync/index.js';
import type {
  GenerateOptions,
  ProviderClient,
  ProviderRequest,
  ProviderResponse,
} from './providers/types.js';

const BASE_TIME = Date.parse('2026-12-25T12:00:00.000Z');

const CAPS: ProviderCapabilities = {
  structuredOutput: true,
  streaming: false,
  vision: false,
  toolCalling: true,
  harnessTools: false,
  coreMcpTools: false,
  webTools: true,
  toolCategories: ['web', 'files', 'mcp', 'other'],
  permissionTiers: [],
  usageReporting: true,
  costReporting: true,
  modelDiscovery: false,
};

const USAGE: TaskUsage = {
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  costUsd: 0.001,
  costKnown: true,
};

const EMPTY_SCHEMA = {
  type: 'object' as const,
  properties: {},
  additionalProperties: false,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

class FakeScheduler implements TaskQueueScheduler {
  private readonly timers = new Map<number, { callback: () => void; delayMs: number }>();
  private nextId = 1;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
}

function scheduler(): TaskQueueScheduler {
  return new FakeScheduler();
}

class Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
  constructor() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    this.promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.resolve = resolve;
    this.reject = reject;
  }
}

async function waitFor(predicate: () => boolean, message = 'condition'): Promise<void> {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function response(text: string, patch: Partial<ProviderResponse> = {}): ProviderResponse {
  return { text, toolCalls: [], usage: USAGE, finishReason: 'stop', ...patch };
}

function tutorRegistration(
  name: string,
  calls: string[],
  execute?: ToolRegistration['execute'],
): ToolRegistration {
  return {
    owner: { kind: 'core' },
    name,
    description: `Tutor ${name}`,
    group: 'core',
    scope: 'learning.tutor',
    category: 'other',
    requiredGrant: 'core',
    inputSchema: EMPTY_SCHEMA,
    execute:
      execute ??
      ((_input, context) => {
        calls.push(`${context.taskId}:${name}`);
        return { content: JSON.stringify({ ok: true, name }) };
      }),
  };
}

interface EnvironmentOptions {
  capabilities?: ProviderCapabilities;
  providerConfig?: Partial<ProviderConfig>;
  routing?: RoutingConfig;
  handler?: (
    request: ProviderRequest,
    attempt: number,
    options: GenerateOptions | undefined,
  ) => Promise<ProviderResponse>;
  tutorTools?: (record: TaskRecord, calls: string[]) => ToolRegistration[];
  tutorEnabled?: boolean;
  allowed?: () => boolean;
  authorized?: () => boolean;
  discoveryGranted?: (modelId: string) => boolean | undefined;
  prepare?: (
    record: TaskRecord,
  ) => { role: 'system' | 'user' | 'assistant' | 'tool'; content: string }[];
  maxToolCalls?: number;
  queueConcurrency?: number;
  onDiscard?: (taskId: string) => void;
  grantsSetup?: (grants: GrantStore) => void;
}

interface Environment {
  dir: string;
  clock: { now: number };
  taskStore: TaskStore;
  grants: GrantStore;
  tools: ToolRegistry;
  gateway: LlmGateway;
  chat: ChatSessionCoordinator;
  store: ChatSessionStore;
  requests: ProviderRequest[];
  toolCalls: string[];
  prepareCalls: number;
  toolsCalls: number;
  discardCalls: string[];
  errors: string[];
  cleanup: () => Promise<void>;
}

const cleanupFns: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanupFns.splice(0)) await cleanup();
});

async function createEnvironment(options: EnvironmentOptions = {}): Promise<Environment> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-tutor-gateway-'));
  const clock = { now: BASE_TIME };
  const timers = scheduler();
  const taskStore = new TaskStore({
    dataDir: dir,
    clock: () => clock.now,
    reporter: () => undefined,
  });
  await taskStore.load();
  const grants = new GrantStore({ clock: () => clock.now });
  grants.setCallerGrants('caller', ['llm.generate']);
  grants.setRouteGrants('default', { coreTools: true });
  options.grantsSetup?.(grants);

  const db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  const store = new ChatSessionStore(db);
  const content = new TaskContentService({
    sequencer: new SyncSequencer(),
    scheduler: timers,
    now: () => clock.now,
    resolveTask: (taskId) => taskStore.get(taskId),
  });
  const chat = new ChatSessionCoordinator(store, taskStore, content);

  const registry = new ProviderRegistry({
    now: () => new Date(clock.now),
    reportError: () => undefined,
  });
  const capabilities = options.capabilities ?? CAPS;
  registry.register({
    type: 'tutor-test',
    label: 'Tutor Test',
    configFields: [{ kind: 'text', key: 'baseUrl', label: 'Base URL' }],
    createAdapter: () => ({
      capabilities: () => capabilities,
      status: async () => ({ state: 'ready' }),
      listCatalog: async () => ({
        models: [
          {
            id: 'model-a',
            label: 'Model A',
            supportsTools: capabilities.toolCalling,
            supportsStructuredOutput: capabilities.structuredOutput,
            supportsVision: capabilities.vision,
          },
        ],
      }),
    }),
  });
  registry.upsertConfig({
    id: 'p1',
    type: 'tutor-test',
    label: 'P1',
    enabled: true,
    settings: { baseUrl: 'https://test' },
    tools: { enabled: true, disabledTools: [] },
    ...options.providerConfig,
  });
  await registry.refreshCatalog('p1');

  const tools = new ToolRegistry();
  const globalExecute = (): { content: string } => ({ content: 'global tool' });
  tools.register({
    owner: { kind: 'core' },
    name: 'echo',
    description: 'Global echo',
    group: 'core',
    scope: 'task',
    category: 'other',
    requiredGrant: 'core',
    inputSchema: EMPTY_SCHEMA,
    execute: globalExecute,
  });

  const requests: ProviderRequest[] = [];
  const toolCalls: string[] = [];
  const discardCalls: string[] = [];
  const errors: string[] = [];
  let prepareCalls = 0;
  let toolsCalls = 0;
  const handler = options.handler ?? (async () => response('Default tutor reply'));
  const client: ProviderClient = {
    async generate(request, generateOptions) {
      requests.push({
        ...request,
        messages: request.messages.map((message) => ({ ...message })),
      });
      return handler(request, requests.length, generateOptions);
    },
  };
  const allowed = options.allowed ?? (() => true);
  const authorized = options.authorized ?? (() => true);
  const tutor: TutorGateway | undefined =
    options.tutorEnabled === false
      ? undefined
      : {
          allowed: () => allowed(),
          authorized: () => authorized(),
          ...(options.discoveryGranted !== undefined
            ? { discoveryGranted: options.discoveryGranted }
            : {}),
          prepare: (record) => {
            prepareCalls += 1;
            if (options.prepare) return options.prepare(record);
            return [
              { role: 'system', content: 'Tutor phase-safe context' },
              { role: 'user', content: record.request.messages[0]?.content ?? '' },
            ];
          },
          tools: (record) => {
            toolsCalls += 1;
            if (options.tutorTools) return options.tutorTools(record, toolCalls);
            return TUTOR_TOOL_NAMES.map((name) => tutorRegistration(name, toolCalls));
          },
          discard: (taskId) => {
            discardCalls.push(taskId);
            options.onDiscard?.(taskId);
          },
        };

  const routing =
    options.routing ??
    ({
      defaultRoute: {
        configId: 'p1',
        model: 'model-a',
        toolPolicy: {
          coreTools: true,
          preapproved: [],
          unmatched: 'deny',
        },
      },
      purposes: {},
    } satisfies RoutingConfig);

  const gateway = new LlmGateway({
    chat,
    clock: () => clock.now,
    scheduler: timers,
    idFactory: (() => {
      let next = 0;
      return () => `tutor-task-${++next}`;
    })(),
    providers: registry,
    getRoutingConfig: () => routing,
    grants,
    taskStore,
    permissions: new PermissionEngine({ clock: () => clock.now, timers, onError: () => undefined }),
    tools,
    projections: createLlmSyncProjections({
      sequencer: new SyncSequencer(),
      onError: () => undefined,
    }),
    clientFactory: () => client,
    onError: (error, context) => errors.push(`${context.operation}:${String(error)}`),
    ...(tutor !== undefined ? { tutor } : {}),
    ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
    queueConcurrency: options.queueConcurrency ?? 4,
  });

  const cleanup = async (): Promise<void> => {
    await gateway.shutdown().catch(() => undefined);
    db.close();
    await rm(dir, { recursive: true, force: true });
  };
  cleanupFns.push(cleanup);
  return {
    dir,
    clock,
    taskStore,
    grants,
    tools,
    gateway,
    chat,
    store,
    requests,
    toolCalls,
    get prepareCalls() {
      return prepareCalls;
    },
    get toolsCalls() {
      return toolsCalls;
    },
    discardCalls,
    errors,
    cleanup,
  };
}

function chatTurn(index: number, sessionId: string, tutor?: ChatTurn['tutor']): ChatTurn {
  return {
    sessionId,
    turnId: `turn-${sessionId}-${index}`,
    learnerMessageId: `learner-${sessionId}-${index}`,
    assistantMessageId: `assistant-${sessionId}-${index}`,
    modelId: 'p1/model-a',
    create: index === 1,
    ...(tutor !== undefined ? { tutor } : {}),
  };
}

function chatSubmission(
  chat: ChatTurn,
  content: string,
  idempotencyKey = `key-${chat.turnId}`,
): TaskSubmitRequest {
  return {
    idempotencyKey,
    purpose: 'chat',
    route: { configId: 'p1', model: 'model-a' },
    messages: [{ role: 'user', content }],
    chat,
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(BASE_TIME + 60_000),
  };
}

function seedSession(store: ChatSessionStore, sessionId: string): void {
  store.commit({
    chat: chatTurn(1, sessionId),
    learnerText: 'Earlier question',
    assistantText: 'Earlier answer',
    stopped: false,
  });
}

function toolNames(request: ProviderRequest): string[] | undefined {
  return request.tools?.map((tool: ToolDefinition) => tool.name);
}

describe('tutor gateway scoping', () => {
  test('ordinary chat ignores broad route policy and never receives tools', async () => {
    const env = await createEnvironment({
      handler: async () => response('Plain reply'),
    });
    seedSession(env.store, 'plain-session');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'plain-session'), 'Current question'),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'succeeded');
    expect(env.prepareCalls).toBe(0);
    expect(env.toolsCalls).toBe(0);
    expect(env.discardCalls).toEqual([]);
    expect(env.requests).toHaveLength(1);
    expect(toolNames(env.requests[0]!)).toBeUndefined();
    expect(env.requests[0]?.messages).toEqual([
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Current question' },
    ]);
  });

  test('program generation does not inherit route tool policy', async () => {
    const env = await createEnvironment({
      handler: async () => response('{"program":"x"}'),
    });
    const responseTask = await env.gateway.submitTask('caller', {
      idempotencyKey: 'program-1',
      purpose: 'program-generation',
      route: { configId: 'p1', model: 'model-a' },
      messages: [{ role: 'user', content: 'Generate a program' }],
      budget: { maxWallMs: 60_000 },
      deadlineAt: iso(BASE_TIME + 60_000),
    });
    await waitFor(() => env.taskStore.get(responseTask.taskId)?.status === 'succeeded');
    expect(env.toolsCalls).toBe(0);
    expect(env.requests).toHaveLength(1);
    expect(toolNames(env.requests[0]!)).toBeUndefined();
  });

  test('explicit tutor turns fail closed when consent or caller authorization is absent', async () => {
    let allowed = false;
    const env = await createEnvironment({ allowed: () => allowed });
    seedSession(env.store, 'denied-session');
    const denied = chatSubmission(
      chatTurn(2, 'denied-session', {
        intent: 'response',
        stepId: 'step-1',
        revision: 2,
        operationId: 'answer-1',
      }),
      'Answer submitted for feedback.',
    );
    await expect(env.gateway.submitTask('caller', denied)).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect(env.taskStore.list()).toEqual([]);

    allowed = true;
    env.grants.setCallerGrants('caller', []);
    await expect(env.gateway.submitTask('caller', denied)).rejects.toMatchObject({
      code: 'unauthorized',
    });
    await env.cleanup();

    const noHook = await createEnvironment({ tutorEnabled: false });
    seedSession(noHook.store, 'no-hook');
    await expect(
      noHook.gateway.submitTask(
        'caller',
        chatSubmission(chatTurn(2, 'no-hook', { intent: 'conversation' }), 'Teach me'),
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' });
  });

  test('tutor tools are exact, prepared context replaces history, audit and cost aggregate, and discard follows commit', async () => {
    const envRef: { current?: Environment } = {};
    const discardObservations: { status?: string; messages: string[] }[] = [];
    const env = await createEnvironment({
      handler: async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) {
          return response('Tutor final answer');
        }
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_learning_get_plan', arguments: {} }],
        });
      },
      tutorTools: (record, calls) => [
        ...TUTOR_TOOL_NAMES.map((name) => tutorRegistration(name, calls)),
        tutorRegistration('program.apply', calls),
        {
          ...tutorRegistration('learning.get_progress', calls),
          group: 'plugin',
        },
      ],
      onDiscard: (taskId) => {
        const current = envRef.current;
        if (!current) return;
        const record = current.taskStore.get(taskId);
        const transcript = current.store.transcript('tutor-session');
        discardObservations.push({
          ...(record !== undefined ? { status: record.status } : {}),
          messages: transcript.messages.map((message) => message.text),
        });
      },
    });
    envRef.current = env;
    seedSession(env.store, 'tutor-session');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'tutor-session', { intent: 'conversation' }),
        'Current learner prompt',
      ),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'succeeded');

    expect(env.requests).toHaveLength(2);
    const expectedNames = TUTOR_TOOL_NAMES.map(tutorToolWireAlias);
    expect(toolNames(env.requests[0]!)).toEqual(expectedNames);
    expect(toolNames(env.requests[1]!)).toEqual(expectedNames);
    expect(env.requests[0]?.messages).toEqual([
      { role: 'system', content: 'Tutor phase-safe context' },
      { role: 'user', content: 'Current learner prompt' },
    ]);
    expect(env.prepareCalls).toBe(1);
    expect(env.toolsCalls).toBe(1);
    expect(env.toolCalls).toEqual([`${task.taskId}:learning.get_plan`]);
    expect(env.discardCalls).toEqual([task.taskId]);

    const record = env.taskStore.get(task.taskId)!;
    expect(record.request.messages).toEqual([{ role: 'user', content: 'Current learner prompt' }]);
    expect(record.toolCalls.total).toBe(1);
    expect(record.toolCalls.events[0]).toMatchObject({
      name: 'core_learning_get_plan',
      source: { kind: 'core' },
      status: 'succeeded',
      category: 'other',
    });
    expect(record.usage).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      costUsd: 0.002,
      costKnown: true,
    });
    expect(discardObservations).toEqual([
      {
        status: 'succeeded',
        messages: [
          'Earlier question',
          'Earlier answer',
          'Current learner prompt',
          'Tutor final answer',
        ],
      },
    ]);
  });

  test.each(['learning.present', 'learning.propose_assessment'])(
    '%s releases the only provider slot without paying for a closing turn',
    async (name) => {
      const env = await createEnvironment({
        queueConcurrency: 1,
        handler: async (_request, attempt) =>
          attempt === 1
            ? response('', {
                finishReason: 'tool_calls',
                toolCalls: [{ id: 'terminal', name: tutorToolWireAlias(name), arguments: {} }],
              })
            : response('Other lesson'),
      });
      const first = chatSubmission(
        chatTurn(1, 'lesson', { intent: 'conversation' }),
        'Where should I start?',
      );
      const task = await env.gateway.submitTask('caller', first);
      const other = await env.gateway.submitTask(
        'caller',
        chatSubmission(chatTurn(1, 'other'), 'Another topic'),
      );
      await waitFor(() => env.taskStore.get(other.taskId)?.status === 'succeeded');
      expect(env.taskStore.get(task.taskId)).toMatchObject({
        status: 'succeeded',
        usage: { totalTokens: 15 },
      });
      expect(env.toolCalls).toEqual([`${task.taskId}:${name}`]);
      expect(env.requests).toHaveLength(2);
      expect(env.requests[1]?.messages).toEqual([{ role: 'user', content: 'Another topic' }]);
      expect(await env.gateway.submitTask('caller', first)).toMatchObject({
        taskId: task.taskId,
        deduplicated: true,
      });
    },
  );

  test('rejects mixed terminal calls before staging any action', async () => {
    const env = await createEnvironment({
      handler: async () =>
        response('', {
          finishReason: 'tool_calls',
          toolCalls: [
            { id: 'present', name: 'core_learning_present', arguments: {} },
            { id: 'read', name: 'core_learning_get_plan', arguments: {} },
          ],
        }),
    });
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(1, 'mixed', { intent: 'conversation' }), 'New task'),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'failed');
    expect(env.taskStore.get(task.taskId)?.error?.code).toBe('provider_protocol_error');
    expect(env.toolCalls).toEqual([]);
    expect(env.store.get('mixed')).toBeUndefined();
  });

  test('cannot authorize review with just a model grant and a fabricated answer id', async () => {
    const env = await createEnvironment();
    seedSession(env.store, 'forged');
    const turn = chatTurn(2, 'forged', {
      intent: 'response',
      stepId: 'unknown',
      revision: 2,
      operationId: 'missing',
    });
    await expect(
      env.gateway.submitTask('caller', chatSubmission(turn, 'Answer submitted for feedback.')),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(env.requests).toHaveLength(0);
    expect(env.store.transcript('forged').messages).toHaveLength(2);
  });

  test('explicit extended route grants expose exact discovery tools only with widgets', async () => {
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const legacyEnv = await createEnvironment({
      grantsSetup: (grants) => grants.setRouteGrants('default', { coreTools: extended }),
      tutorTools: (_record, calls) => extended.map((name) => tutorRegistration(name, calls)),
    });
    seedSession(legacyEnv.store, 'no-widgets');
    const legacyTask = await legacyEnv.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'no-widgets', { intent: 'conversation' }), 'Teach me'),
    );
    await waitFor(() => legacyEnv.taskStore.get(legacyTask.taskId)?.status === 'succeeded');
    expect(toolNames(legacyEnv.requests[0]!)).toEqual(TUTOR_TOOL_NAMES.map(tutorToolWireAlias));

    const widgetEnv = await createEnvironment({
      grantsSetup: (grants) => grants.setRouteGrants('default', { coreTools: extended }),
      tutorTools: (_record, calls) => extended.map((name) => tutorRegistration(name, calls)),
      handler: async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) {
          return response('Tutor final answer');
        }
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [
            { id: 'search', name: 'core_ui_search', arguments: {} },
            { id: 'describe', name: 'core_ui_describe', arguments: {} },
          ],
        });
      },
    });
    seedSession(widgetEnv.store, 'with-widgets');
    const widgetTask = await widgetEnv.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'with-widgets', {
          intent: 'conversation',
          widgets: ['ai-tutor/Ordering@1'],
        }),
        'Teach me with a widget',
      ),
    );
    await waitFor(() => widgetEnv.taskStore.get(widgetTask.taskId)?.status === 'succeeded');
    const expected = extended.map(tutorToolWireAlias);
    expect(toolNames(widgetEnv.requests[0]!)).toEqual(expected);
    expect(toolNames(widgetEnv.requests[1]!)).toEqual(expected);
    expect(widgetEnv.toolCalls).toEqual([
      `${widgetTask.taskId}:ui.search`,
      `${widgetTask.taskId}:ui.describe`,
    ]);
    expect(widgetEnv.taskStore.get(widgetTask.taskId)?.routeSnapshot.toolPolicy.coreTools).toEqual(
      extended,
    );
  });

  test('explicit per-model discovery approval adds tools without naming them in route grants', async () => {
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const approved = await createEnvironment({
      discoveryGranted: (modelId) => modelId === 'p1/model-a',
      tutorTools: (_record, calls) => extended.map((name) => tutorRegistration(name, calls)),
    });
    seedSession(approved.store, 'per-model-widgets');
    const widgetTask = await approved.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'per-model-widgets', {
          intent: 'conversation',
          widgets: ['ai-tutor/Ordering@1'],
        }),
        'Teach me with a widget',
      ),
    );
    await waitFor(() => approved.taskStore.get(widgetTask.taskId)?.status === 'succeeded');
    expect(toolNames(approved.requests[0]!)).toEqual(extended.map(tutorToolWireAlias));

    seedSession(approved.store, 'per-model-no-widgets');
    const plainTask = await approved.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'per-model-no-widgets', { intent: 'conversation' }),
        'Teach me plainly',
      ),
    );
    await waitFor(() => approved.taskStore.get(plainTask.taskId)?.status === 'succeeded');
    expect(toolNames(approved.requests[1]!)).toEqual(TUTOR_TOOL_NAMES.map(tutorToolWireAlias));

    const denied = await createEnvironment({
      grantsSetup: (grants) => grants.setRouteGrants('default', { coreTools: extended }),
      discoveryGranted: () => false,
      tutorTools: (_record, calls) => extended.map((name) => tutorRegistration(name, calls)),
    });
    seedSession(denied.store, 'per-model-denied');
    const deniedTask = await denied.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'per-model-denied', {
          intent: 'conversation',
          widgets: ['ai-tutor/Ordering@1'],
        }),
        'Teach me with a widget',
      ),
    );
    await waitFor(() => denied.taskStore.get(deniedTask.taskId)?.status === 'succeeded');
    expect(toolNames(denied.requests[0]!)).toEqual(TUTOR_TOOL_NAMES.map(tutorToolWireAlias));
  });

  test('route grant revocation after discovery stops the task before reusing the tools', async () => {
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const envRef: { current?: Environment } = {};
    const env = await createEnvironment({
      grantsSetup: (grants) => grants.setRouteGrants('default', { coreTools: extended }),
      authorized: () => {
        const coreTools = envRef.current?.grants.getRouteGrants('default').coreTools;
        return (
          Array.isArray(coreTools) &&
          coreTools.includes('ui.search') &&
          coreTools.includes('ui.describe')
        );
      },
      handler: async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) {
          return response('Should not run');
        }
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'search', name: 'core_ui_search', arguments: {} }],
        });
      },
      tutorTools: (_record, calls) =>
        extended.map((name) =>
          tutorRegistration(
            name,
            calls,
            name === 'ui.search'
              ? (_input, context) => {
                  calls.push(`${context.taskId}:${name}`);
                  envRef.current?.grants.setRouteGrants('default', {
                    coreTools: [...TUTOR_TOOL_NAMES],
                  });
                  return { content: JSON.stringify({ ok: true, name }) };
                }
              : undefined,
          ),
        ),
    });
    envRef.current = env;
    seedSession(env.store, 'revoked-widgets');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'revoked-widgets', {
          intent: 'conversation',
          widgets: ['ai-tutor/Ordering@1'],
        }),
        'Show me a trace',
      ),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'failed');
    const record = env.taskStore.get(task.taskId)!;
    expect(record.error?.code).toBe('unauthorized');
    expect(record.routeSnapshot.toolPolicy.coreTools).toEqual(extended);
    expect(env.requests).toHaveLength(1);
    expect(env.toolCalls).toEqual([`${task.taskId}:ui.search`]);
    expect(env.discardCalls).toEqual([task.taskId]);
  });

  test('provider disabled tools are excluded from tutor definitions', async () => {
    const env = await createEnvironment({
      providerConfig: { tools: { enabled: true, disabledTools: ['learning.get_progress'] } },
      handler: async () => response('Answer without progress tool'),
    });
    seedSession(env.store, 'filtered-session');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(
        chatTurn(2, 'filtered-session', { intent: 'conversation', stepId: 'step-1', revision: 1 }),
        'Question',
      ),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'succeeded');
    expect(toolNames(env.requests[0]!)).toEqual(
      TUTOR_TOOL_NAMES.filter((name) => name !== 'learning.get_progress').map(tutorToolWireAlias),
    );
  });

  test('provider tools disabled fails explicit tutor submission closed', async () => {
    const env = await createEnvironment({
      providerConfig: { tools: { enabled: false, disabledTools: [] } },
    });
    seedSession(env.store, 'disabled-provider');
    await expect(
      env.gateway.submitTask(
        'caller',
        chatSubmission(chatTurn(2, 'disabled-provider', { intent: 'conversation' }), 'Teach me'),
      ),
    ).rejects.toMatchObject({ code: 'no_compatible_provider' });
    expect(env.taskStore.list()).toEqual([]);
  });

  test('revoking authorization during a tool call stops the task before another continuation', async () => {
    let authorized = true;
    const env = await createEnvironment({
      authorized: () => authorized,
      handler: async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) {
          return response('Should not run');
        }
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_learning_get_plan', arguments: {} }],
        });
      },
      tutorTools: (_record, calls) => [
        ...TUTOR_TOOL_NAMES.map((name, index) =>
          tutorRegistration(
            name,
            calls,
            index === 0
              ? (_input, context) => {
                  calls.push(`${context.taskId}:${name}`);
                  authorized = false;
                  return { content: JSON.stringify({ ok: true, name }) };
                }
              : undefined,
          ),
        ),
      ],
    });
    seedSession(env.store, 'revoke-run');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'revoke-run', { intent: 'conversation' }), 'Teach me'),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'failed');
    const record = env.taskStore.get(task.taskId)!;
    expect(record.error?.code).toBe('unauthorized');
    expect(env.requests).toHaveLength(1);
    expect(env.toolCalls).toHaveLength(1);
    expect(env.discardCalls).toEqual([task.taskId]);
  });

  test('revokeTutorTasks cancels only tutor tasks while ordinary chat remains usable', async () => {
    const ordinaryReply = new Deferred<ProviderResponse>();
    const tutorReply = new Deferred<ProviderResponse>();
    const env = await createEnvironment({
      authorized: () => true,
      prepare: () => [{ role: 'user', content: 'PREPARED TUTOR CONTEXT' }],
      handler: async (request) => {
        if (request.messages.some((message) => message.content === 'PREPARED TUTOR CONTEXT')) {
          return tutorReply.promise;
        }
        return ordinaryReply.promise;
      },
    });
    seedSession(env.store, 'ordinary-session');
    seedSession(env.store, 'tutor-active');
    const ordinaryTask = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'ordinary-session'), 'Ordinary turn'),
    );
    const tutorTask = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'tutor-active', { intent: 'conversation' }), 'Tutor turn'),
    );
    await waitFor(() => env.requests.length === 2);
    await expect(env.gateway.revokeTutorTasks()).resolves.toEqual([tutorTask.taskId]);
    await waitFor(() => env.taskStore.get(tutorTask.taskId)?.status === 'cancelled');
    expect(env.taskStore.get(ordinaryTask.taskId)?.status).toBe('running');
    expect(env.discardCalls).toEqual([tutorTask.taskId]);

    ordinaryReply.resolve(response('Ordinary finished'));
    await waitFor(() => env.taskStore.get(ordinaryTask.taskId)?.status === 'succeeded');
    expect(env.discardCalls).toEqual([tutorTask.taskId]);
  });

  test('exhausted tool continuations stop with llm_tool_limit and aggregate usage', async () => {
    const env = await createEnvironment({
      maxToolCalls: 1,
      handler: async () =>
        response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_learning_get_plan', arguments: {} }],
        }),
    });
    seedSession(env.store, 'limit-session');
    const task = await env.gateway.submitTask(
      'caller',
      chatSubmission(chatTurn(2, 'limit-session', { intent: 'conversation' }), 'Teach me'),
    );
    await waitFor(() => env.taskStore.get(task.taskId)?.status === 'failed');
    const record = env.taskStore.get(task.taskId)!;
    expect(record.error?.code).toBe('llm_tool_limit');
    expect(env.requests).toHaveLength(2);
    expect(env.toolCalls).toHaveLength(1);
    expect(record.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(env.discardCalls).toEqual([task.taskId]);
  });
});
