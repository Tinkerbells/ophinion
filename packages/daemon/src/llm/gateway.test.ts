import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { PROGRAM_AUTHORING_SKILL } from '@ophinion/program';
import { TaskMcpEndpoint } from './mcp-server.js';
import { registerProgramAuthoringTools } from './program-tools.js';
import { TaskMcpTokenRegistry } from './token-registry.js';
import { TASK_MCP_TOKEN_ENV, TASK_MCP_URL_ENV } from './program-workspace.js';
import { openDaemonDatabase } from '../database/index.js';
import { ChatSessionCoordinator } from './chat-coordinator.js';
import { ChatSessionStore, chatSessionsModule, ChatStoreError } from './chat-store.js';
import { TaskContentService } from './task-content.js';
import {
  CHAT_MESSAGE_MAX_BYTES,
  LLM_MESSAGE_MAX_LENGTH,
  LLM_MESSAGES_MAX_COUNT,
} from '@ophinion/protocol/llm';
import type {
  JsonSchema,
  PermissionRequest,
  ProviderCapabilities,
  ProviderConfig,
  RoutingConfig,
  TaskContentDelta,
  TaskRecord,
  TaskSubmitRequest,
  TaskUsage,
  ToolPolicy,
} from '@ophinion/protocol/llm';
import { LlmGateway, type LlmGatewayOptions, type TaskContentEvent } from './gateway.js';
import type { TaskContentDeltaEvent, TaskContentSegmentEvent } from './task-execution.js';
import { GrantStore } from './grants.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry } from './registry.js';
import { nodeTaskStoreFs, TaskStore, type TaskStoreFs } from './task-store.js';
import { ToolRegistry, type ToolRegistration } from './tools.js';
import { createLlmSyncProjections } from './sync-projection.js';
import { SecretStore } from './secrets.js';
import { SyncSequencer } from '../sync/index.js';
import { WorkspaceManager } from './workspace.js';
import { providerError } from './providers/types.js';
import type {
  GenerateOptions,
  ProviderClient,
  ProviderRequest,
  ProviderResponse,
} from './providers/types.js';
import type {
  HarnessChild,
  HarnessReadable,
  HarnessWritable,
  ProcessPort,
  ProcessSpawnOptions,
} from './providers/harness-process.js';
import { createClaudeCodeAdapter } from './providers/claude-code.js';
import type { StructuredLogEntry } from './errors.js';

const BASE_TIME = Date.parse('2026-12-25T12:00:00.000Z');
// eslint-disable-next-line sonarjs/no-clear-text-protocols
const TEST_BASE_URL = 'http://test';

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

class FakeScheduler {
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

  runAll(): void {
    while (this.runMin() !== null) {
      // Bounded by test scripts; deadline timers may be cleared by completion.
      if (this.timers.size > 32) break;
    }
  }
}

class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

function flushImmediate(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, message = 'condition'): Promise<void> {
  // Store transitions wait on filesystem writes, not a fixed number of event-loop turns.
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await flushImmediate();
  }
  throw new Error(`Timed out waiting for ${message}`);
}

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

const HARNESS_CAPS: ProviderCapabilities = {
  structuredOutput: false,
  streaming: false,
  vision: false,
  toolCalling: false,
  harnessTools: true,
  coreMcpTools: true,
  webTools: false,
  toolCategories: ['web', 'files', 'mcp', 'other'],
  permissionTiers: ['no_tools', 'workspace', 'host'],
  usageReporting: true,
  costReporting: false,
  modelDiscovery: false,
};

const usage = (patch: Partial<TaskUsage> = {}): TaskUsage => ({
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  costUsd: 0.001,
  costKnown: true,
  ...patch,
});

const echoSchema: JsonSchema = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

function coreTool(name: string, execute: ToolRegistration['execute']): ToolRegistration {
  return {
    owner: { kind: 'core' },
    name,
    description: `Core ${name}`,
    group: 'core',
    scope: 'task',
    category: 'other',
    requiredGrant: 'core',
    inputSchema: echoSchema,
    execute,
  };
}

interface FakeProviderSetup {
  handler: (
    request: ProviderRequest,
    attempt: number,
    options: GenerateOptions | undefined,
  ) => Promise<ProviderResponse>;
  requests: ProviderRequest[];
  client: ProviderClient;
}

function makeClient(
  handler: (
    request: ProviderRequest,
    attempt: number,
    options: GenerateOptions | undefined,
  ) => Promise<ProviderResponse>,
): FakeProviderSetup {
  const requests: ProviderRequest[] = [];
  let attempts = 0;
  const client: ProviderClient = {
    async generate(request, options) {
      attempts += 1;
      requests.push(request);
      return handler(request, attempts, options);
    },
  };
  return { handler, requests, client };
}

function response(text: string, patch: Partial<ProviderResponse> = {}): ProviderResponse {
  return {
    text,
    toolCalls: [],
    usage: usage(),
    finishReason: 'stop',
    ...patch,
  };
}

function submitRequest(patch: Partial<TaskSubmitRequest> = {}): TaskSubmitRequest {
  return {
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}`,
    purpose: 'chat',
    messages: [{ role: 'user', content: 'prompt-secret' }],
    budget: { maxWallMs: 60_000 },
    deadlineAt: iso(BASE_TIME + 60_000),
    ...patch,
  };
}

function toolPolicy(patch: Partial<ToolPolicy> = {}): ToolPolicy {
  return {
    preapproved: [{ kind: 'tool', name: 'echo' }],
    unmatched: 'deny',
    ...patch,
  };
}

interface TestEnvironment {
  chat?: ChatSessionCoordinator;
  dir: string;
  clock: { now: number };
  scheduler: FakeScheduler;
  secrets: Map<string, string>;
  taskStore: TaskStore;
  grants: GrantStore;
  permissions: PermissionEngine;
  registry: ProviderRegistry;
  tools: ToolRegistry;
  workspaces: WorkspaceManager;
  logs: StructuredLogEntry[];
  errors: { error: unknown; operation: string }[];
  gateway: LlmGateway;
  clients: Map<string, ProviderClient>;
  routing: RoutingConfig;
  cleanup: () => Promise<void>;
}

async function setupEnvironment(
  options: {
    capabilities?: ProviderCapabilities;
    models?: ProviderRegistry extends never
      ? never
      : { id: string; pricing?: { inputPerMillion: number; outputPerMillion: number } }[];
    tools?: ToolRegistration[];
    routing?: RoutingConfig;
    client?: ProviderClient;
    clients?: Record<string, ProviderClient>;
    providerType?: string;
    providerConfig?: Partial<ProviderConfig>;
    extraProviders?: {
      id: string;
      type: string;
      models?: { id: string }[];
      capabilities?: ProviderCapabilities;
    }[];
    grantsSetup?: (grants: GrantStore) => void;
    permissionTimeoutMs?: number;
    maxToolCalls?: number;
    resultCapBytes?: number;
    retry?: LlmGatewayOptions['retry'];
    spendingCap?: LlmGatewayOptions['spendingCap'];
    gatewayExtras?: Partial<LlmGatewayOptions>;
    permissions?: PermissionEngine;
    dataDir?: string;
    removeDirOnCleanup?: boolean;
    retention?: { maxCompleted?: number; ttlMs?: number };
    taskStoreFs?: TaskStoreFs;
    chatStore?: ChatSessionStore;
  } = {},
): Promise<TestEnvironment> {
  const dir = options.dataDir ?? (await mkdtemp(join(tmpdir(), 'ophinion-gateway-')));
  const clock = { now: BASE_TIME };
  const scheduler = new FakeScheduler();
  const logs: StructuredLogEntry[] = [];
  const errors: { error: unknown; operation: string }[] = [];
  const secrets = new Map<string, string>();
  const taskStore = new TaskStore({
    dataDir: dir,
    clock: () => clock.now,
    reporter: () => undefined,
    ...(options.retention !== undefined ? { retention: options.retention } : {}),
    ...(options.taskStoreFs !== undefined ? { fs: options.taskStoreFs } : {}),
  });
  await taskStore.load();
  const grants = new GrantStore({ clock: () => clock.now });
  grants.setCallerGrants('caller', ['llm.generate', 'llm.tools']);
  grants.setCallerGrants('caller-2', ['llm.generate', 'llm.tools']);
  grants.setToolsEnabled(true);
  for (const group of ['web', 'core', 'plugin', 'mcp'] as const) grants.setToolGroup(group, true);
  grants.setConsents({ web: true, network: true, host: true, privateNetwork: true });
  grants.setRouteGrants('default', { coreTools: true });
  options.grantsSetup?.(grants);

  const registry = new ProviderRegistry({
    now: () => new Date(clock.now),
    reportError: () => undefined,
  });
  const capabilities = options.capabilities ?? CAPS;
  const models = options.models ?? [{ id: 'model-a' }];
  const providerType = options.providerType ?? 'test-provider';
  registry.register({
    type: providerType,
    label: 'Test Provider',
    configFields: [{ kind: 'text', key: 'baseUrl', label: 'Base URL' }],
    createAdapter: () => ({
      capabilities: () => capabilities,
      status: async () => ({ state: 'ready' }),
      listCatalog: async () => ({
        models: models.map((model) => ({
          id: model.id,
          label: model.id,
          supportsTools: capabilities.toolCalling,
          supportsStructuredOutput: capabilities.structuredOutput,
          supportsVision: capabilities.vision,
          ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
        })),
      }),
    }),
  });
  if (providerType !== 'claude-code') {
    registry.upsertConfig({
      id: 'p1',
      type: providerType,
      label: 'P1',
      enabled: true,
      settings: { baseUrl: TEST_BASE_URL },
      tools: { enabled: true, disabledTools: [] },
      ...options.providerConfig,
    });
    await registry.refreshCatalog('p1');
  }
  for (const extra of options.extraProviders ?? []) {
    if (!registry.hasType(extra.type)) {
      const extraCaps = extra.capabilities ?? CAPS;
      const extraModels = extra.models ?? [{ id: 'model-a' }];
      registry.register({
        type: extra.type,
        label: extra.type,
        configFields: [{ kind: 'text', key: 'baseUrl', label: 'Base URL' }],
        createAdapter: () => ({
          capabilities: () => extraCaps,
          status: async () => ({ state: 'ready' }),
          listCatalog: async () => ({
            models: extraModels.map((model) => ({
              id: model.id,
              label: model.id,
              supportsTools: extraCaps.toolCalling,
              supportsStructuredOutput: extraCaps.structuredOutput,
              supportsVision: extraCaps.vision,
            })),
          }),
        }),
      });
    }
    registry.upsertConfig({
      id: extra.id,
      type: extra.type,
      label: extra.id,
      enabled: true,
      settings: { baseUrl: TEST_BASE_URL },
      tools: { enabled: true, disabledTools: [] },
    });
    await registry.refreshCatalog(extra.id);
  }

  const routing =
    options.routing ??
    ({
      defaultRoute: {
        configId: 'p1',
        model: models[0]?.id ?? 'model-a',
        toolPolicy: toolPolicy({ coreTools: true }),
      },
      purposes: {},
    } satisfies RoutingConfig);

  const tools = new ToolRegistry();
  for (const registration of options.tools ?? [
    coreTool('echo', (input) => ({ content: `echo:${(input as { text: string }).text}` })),
  ]) {
    tools.register(registration);
  }
  const workspaces = new WorkspaceManager({ dataDir: dir, clock: () => clock.now });
  await workspaces.init();

  const permissions =
    options.permissions ??
    new PermissionEngine({
      clock: () => clock.now,
      timers: scheduler,
      permissionTimeoutMs: options.permissionTimeoutMs ?? 5_000,
      onError: () => undefined,
    });

  const clients = new Map<string, ProviderClient>();
  if (options.client) clients.set('p1', options.client);
  for (const [id, client] of Object.entries(options.clients ?? {})) clients.set(id, client);

  const chat =
    options.chatStore &&
    new ChatSessionCoordinator(
      options.chatStore,
      taskStore,
      new TaskContentService({
        sequencer: new SyncSequencer(),
        scheduler,
        now: () => clock.now,
        resolveTask: (id) => taskStore.get(id),
      }),
    );
  const gateway = new LlmGateway({
    chat,
    clock: () => clock.now,
    scheduler,
    idFactory: (() => {
      let next = taskStore.recordCount;
      return () => `task-${++next}`;
    })(),
    providers: registry,
    getRoutingConfig: () => routing,
    grants,
    taskStore,
    permissions,
    tools,
    workspace: workspaces,
    clientFactory: (config) => clients.get(config.id),
    logSink: { write: (entry) => logs.push(entry) },
    onError: (error, context) => errors.push({ error, operation: context.operation }),
    permissionTimeoutMs: options.permissionTimeoutMs ?? 5_000,
    maxToolCalls: options.maxToolCalls,
    resultCapBytes: options.resultCapBytes,
    retry: options.retry,
    spendingCap: options.spendingCap,
    ...options.gatewayExtras,
  });
  return {
    dir,
    clock,
    scheduler,
    secrets,
    taskStore,
    grants,
    permissions,
    registry,
    tools,
    workspaces,
    logs,
    errors,
    gateway,
    chat,
    clients,
    routing,
    cleanup: async () => {
      await gateway.shutdown().catch(() => undefined);
      if (options.removeDirOnCleanup !== false) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

function chatRequest(index: number, sessionId = 'lesson') {
  const chat = {
    sessionId,
    turnId: `turn-${index}`,
    learnerMessageId: `question-${index}`,
    assistantMessageId: `answer-${index}`,
    modelId: 'p1/model-a',
    create: index === 1,
  };
  return {
    ...submitRequest({
      idempotencyKey: `${sessionId}-${index}`,
      route: { configId: 'p1', model: 'model-a' },
      messages: [{ role: 'user', content: `Question ${index}` }],
    }),
    chat,
  };
}

async function chatEnvironment(
  provider: FakeProviderSetup,
  options: Parameters<typeof setupEnvironment>[0] = {},
) {
  const db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  const store = new ChatSessionStore(db);
  const env = await setupEnvironment({
    client: provider.client,
    chatStore: store,
    capabilities: { ...CAPS, streaming: true, reasoningStream: true },
    ...options,
  });
  return {
    ...env,
    store,
    chat: env.chat!,
    cleanup: async () => {
      await env.cleanup();
      db.close();
    },
  };
}

describe('persisted chat lifecycle', () => {
  test('reserves before admission, commits after disconnect, and deduplicates the original request', async () => {
    const reply = new Deferred<ProviderResponse>();
    const provider = makeClient(() => reply.promise);
    const env = await chatEnvironment(provider);
    try {
      const first = chatRequest(1);
      env.store.commit({
        chat: first.chat,
        learnerText: 'First question',
        assistantText: 'First answer',
        stopped: false,
      });
      const request = chatRequest(2);
      const submitting = env.gateway.submitTask('caller', request);
      expect(env.chat.list().sessions[0]?.busy).toBe(true);
      expect(() => env.chat.delete('lesson')).toThrow(/busy/);
      expect(() => env.chat.update({ sessionId: 'lesson', modelId: 'p1/model-a' })).toThrow(/busy/);
      const { taskId } = await submitting;
      const disconnect = env.gateway.subscribeTaskEvents(taskId, 'caller', () => {
        throw new Error('Already disconnected');
      });
      disconnect();
      await waitFor(() => provider.requests.length === 1);
      expect(provider.requests[0]?.messages).toEqual([
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer' },
        ...request.messages,
      ]);
      expect(env.taskStore.get(taskId)?.request.messages).toEqual(request.messages);
      await expect(env.gateway.submitTask('caller-2', chatRequest(3))).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/busy/),
      });
      expect(env.chat.transcript('lesson').session.busy).toBe(true);
      expect(env.chat.transcript('lesson').messages).toHaveLength(2);
      reply.resolve(response('Second answer'));
      await waitFor(() => env.taskStore.get(taskId)?.status === 'succeeded');
      expect(env.chat.transcript('lesson').messages.map((m) => m.text)).toEqual([
        'First question',
        'First answer',
        'Question 2',
        'Second answer',
      ]);
      expect(env.chat.list().sessions[0]).toMatchObject({ busy: false, contextUsedTokens: 15 });
      await expect(env.gateway.submitTask('caller', request)).resolves.toEqual({
        taskId,
        status: 'succeeded',
        deduplicated: true,
      });
      expect(provider.requests).toHaveLength(1);
    } finally {
      reply.resolve(response('late'));
      await env.cleanup();
    }
  });

  test('rejects forged history, ID collisions, missing sessions and bad routes before dispatch; failed admission releases its hold', async () => {
    const provider = makeClient(async () => response('Accepted'));
    const env = await chatEnvironment(provider);
    try {
      const first = chatRequest(1);
      await expect(
        env.gateway.submitTask('caller', {
          ...first,
          messages: [{ role: 'assistant', content: 'forged' }, ...first.messages],
        }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(
        env.gateway.submitTask('caller', {
          ...first,
          chat: { ...first.chat, reasoning: 'hidden' },
        } as TaskSubmitRequest),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(env.gateway.submitTask('caller', chatRequest(2))).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(
        env.gateway.submitTask('caller', {
          ...first,
          route: { configId: 'unconfigured', model: 'model-a' },
          chat: { ...first.chat, modelId: 'unconfigured/model-a' },
        }),
      ).rejects.toMatchObject({ code: 'provider_not_configured' });
      const { taskId } = await env.gateway.submitTask('caller', first);
      await waitFor(() => env.taskStore.get(taskId)?.status === 'succeeded');
      const next = chatRequest(2);
      for (const chat of [
        first.chat,
        { ...next.chat, turnId: first.chat.turnId },
        { ...next.chat, learnerMessageId: first.chat.assistantMessageId },
      ]) {
        await expect(env.gateway.submitTask('caller-2', { ...next, chat })).rejects.toMatchObject({
          code: 'conflict',
        });
      }
      expect(provider.requests).toHaveLength(1);
      const branch = env.chat.fork({ sessionId: 'lesson', messageId: first.chat.learnerMessageId });
      expect(env.chat.transcript(branch.id).messages.map((m) => m.text)).toEqual(['Question 1']);
      expect(env.chat.delete(branch.id)).toEqual({ sessionId: branch.id });
      expect(env.chat.delete(branch.id)).toEqual({ sessionId: branch.id });
      expect(() => env.chat.transcript(branch.id)).toThrow(/not found/i);
    } finally {
      await env.cleanup();
    }
  });

  test('Stop freezes only arrived assistant text before buffer release; later history excludes stopped output and reasoning', async () => {
    const late = new Deferred<ProviderResponse>();
    const provider = makeClient(async (_request, attempt, options) => {
      if (attempt > 1) return response('Done');
      options?.onEvent?.({ type: 'reasoning_delta', text: 'private thoughts' });
      options?.onEvent?.({ type: 'output_delta', text: 'Partial secret-' });
      options?.onEvent?.({ type: 'output_delta', text: 'token' });
      const result = await late.promise;
      options?.onEvent?.({ type: 'output_delta', text: 'too late' });
      return result;
    });
    const env = await chatEnvironment(provider, {
      gatewayExtras: { redactionSecrets: ['secret-token'] },
    });
    try {
      const first = chatRequest(1);
      first.messages[0]!.content = 'Ask secret-token';
      const { taskId } = await env.gateway.submitTask('caller', first);
      await waitFor(() => provider.requests.length === 1);
      expect(env.chat.list().sessions).toEqual([]);
      expect(
        await env.chat.stop(
          taskId,
          async () => (await env.gateway.cancelTask('caller', taskId)).cancelled,
        ),
      ).toBe(true);
      expect(env.gateway.taskContent.hasActiveEntry(taskId)).toBe(false);
      expect(provider.requests[0]?.messages).toEqual([{ role: 'user', content: 'Ask [redacted]' }]);
      expect(await readFile(join(env.dir, 'llm', 'tasks.log'), 'utf8')).not.toContain(
        'secret-token',
      );
      late.resolve(response('late answer'));
      const next = await env.gateway.submitTask('caller-2', chatRequest(2));
      await waitFor(() => env.taskStore.get(next.taskId)?.status === 'succeeded');
      expect(provider.requests[1]?.messages).toEqual([
        { role: 'user', content: 'Ask [redacted]' },
        { role: 'user', content: 'Question 2' },
      ]);
      expect(env.chat.transcript('lesson').messages).toMatchObject([
        { text: 'Ask [redacted]' },
        { text: 'Partial [redacted]', status: 'stopped' },
        { text: 'Question 2' },
        { text: 'Done' },
      ]);
    } finally {
      late.resolve(response('late'));
      await env.cleanup();
    }
  });

  test.each(['reasoning only', 'cancel', 'failure', 'timeout', 'shutdown'])(
    '%s does not create an empty session or commit transient output',
    async (mode) => {
      const gate = new Deferred<ProviderResponse>();
      const provider = makeClient(async (_request, _attempt, options) => {
        options?.onEvent?.({ type: 'reasoning_delta', text: 'private' });
        if (mode !== 'reasoning only')
          options?.onEvent?.({ type: 'output_delta', text: 'discard me' });
        if (mode === 'failure') throw providerError('llm_auth_failed', 'denied');
        return gate.promise;
      });
      const env = await chatEnvironment(provider);
      try {
        const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
        await waitFor(() => provider.requests.length === 1);
        if (mode === 'reasoning only')
          await env.chat.stop(taskId, () => env.gateway.queue.cancel(taskId));
        if (mode === 'cancel') await env.gateway.cancelTask('caller', taskId);
        if (mode === 'shutdown') await env.gateway.shutdown();
        if (mode === 'timeout') {
          env.clock.now += 60001;
          env.scheduler.runAll();
        }
        await waitFor(() => Boolean(env.taskStore.get(taskId)?.finishedAt));
        const record = env.taskStore.get(taskId);
        expect(record?.status).toBe(['failure', 'timeout'].includes(mode) ? 'failed' : 'cancelled');
        if (mode === 'timeout') expect(record?.error?.code).toBe('llm_timeout');
        expect(env.chat.list().sessions).toEqual([]);
        expect(env.taskStore.isChatSessionActive('lesson')).toBe(false);
      } finally {
        gate.resolve(response('late'));
        await env.cleanup();
      }
    },
  );

  test('a SQL winner survives a racing Stop and terminal WAL failure, replays once and publishes only committed text', async () => {
    const provider = makeClient(async () => response('Answer secret-token'));
    const env = await chatEnvironment(provider, {
      gatewayExtras: { redactionSecrets: ['secret-token'] },
    });
    try {
      const save = env.taskStore.save.bind(env.taskStore);
      let fail = true;
      env.taskStore.save = async (record) => {
        if (record.status === 'succeeded' && fail) throw new Error('log unavailable');
        await save(record);
      };
      const events: string[] = [];
      env.chat.subscribe((_event, transcript) => {
        if (transcript?.kind === 'append')
          events.push(env.chat.transcript('lesson').messages[1]!.text);
      });
      const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(events).toEqual(['Answer [redacted]']);
      expect(env.taskStore.get(taskId)).toMatchObject({ status: 'running', result: null });
      expect(await env.chat.stop(taskId, () => env.gateway.queue.cancel(taskId))).toBe(false);
      fail = false;
      expect(await env.gateway.reopenStorage()).toBe(true);
      expect(env.taskStore.get(taskId)).toMatchObject({
        status: 'succeeded',
        result: { text: 'Answer [redacted]' },
      });
      expect(events).toEqual(['Answer [redacted]']);
      expect(env.chat.transcript('lesson').session.busy).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  test('bounds prior provider history and returns exactly the persisted truncated answer', async () => {
    const provider = makeClient(async () => response('x'.repeat(CHAT_MESSAGE_MAX_BYTES + 100)));
    const env = await chatEnvironment(provider);
    try {
      const count = LLM_MESSAGES_MAX_COUNT / 2 + 1;
      for (let index = 1; index <= count; index++) {
        env.store.commit({
          chat: chatRequest(index).chat,
          learnerText: `Q${index}`,
          assistantText: index === count ? 'z'.repeat(LLM_MESSAGE_MAX_LENGTH + 10) : `A${index}`,
          stopped: false,
        });
      }
      const next = chatRequest(count + 1);
      const { taskId } = await env.gateway.submitTask('caller', next);
      await waitFor(() => env.taskStore.get(taskId)?.status === 'succeeded');
      const history = provider.requests[0]!.messages;
      expect(history).toHaveLength(LLM_MESSAGES_MAX_COUNT);
      expect(history[0]?.content).toBe('A2');
      expect(history.at(-2)?.content).toHaveLength(LLM_MESSAGE_MAX_LENGTH);
      expect(history.at(-1)).toEqual(next.messages[0]);
      const answer = env.chat.transcript('lesson').messages.at(-1)!;
      expect(answer.truncated).toBe(true);
      expect((await env.gateway.getTask('caller', taskId)).result?.text).toBe(answer.text);
      expect(env.taskStore.get(taskId)?.result?.text).toBe(answer.text);
    } finally {
      await env.cleanup();
    }
  });

  test('a Stop during the successful terminal log write cannot overwrite the SQL winner', async () => {
    const provider = makeClient(async (_request, _attempt, options) => {
      options?.onEvent?.({ type: 'output_delta', text: 'winner' });
      return response('winner');
    });
    const env = await chatEnvironment(provider);
    const gate = new Deferred<void>();
    try {
      const save = env.taskStore.save.bind(env.taskStore);
      let writing = false;
      env.taskStore.save = async (record) => {
        if (record.status === 'succeeded') {
          writing = true;
          await gate.promise;
        }
        await save(record);
      };
      const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
      await waitFor(() => writing);
      expect(env.chat.transcript('lesson').messages[1]?.text).toBe('winner');
      const stopping = env.chat.stop(taskId, () => env.gateway.queue.cancel(taskId));
      gate.resolve();
      expect(await stopping).toBe(false);
      expect(env.taskStore.get(taskId)?.status).toBe('succeeded');
      expect(env.chat.transcript('lesson').messages[1]?.status).toBeUndefined();
    } finally {
      gate.resolve();
      await env.cleanup();
    }
  });

  test('a transient SQL write failure retains the explicit Stop until storage replay', async () => {
    const gate = new Deferred<ProviderResponse>();
    const provider = makeClient((_request, _attempt, options) => {
      options?.onEvent?.({ type: 'output_delta', text: 'Keep this' });
      return gate.promise;
    });
    const env = await chatEnvironment(provider);
    try {
      const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
      await waitFor(() => provider.requests.length === 1);
      vi.spyOn(env.store, 'commit').mockImplementationOnce(() => {
        throw new ChatStoreError('internal', 'Storage unavailable');
      });
      expect(await env.chat.stop(taskId, () => env.gateway.queue.cancel(taskId))).toBe(false);
      expect(env.chat.list().sessions).toEqual([]);
      expect(env.taskStore.get(taskId)?.status).toBe('running');
      expect(await env.gateway.reopenStorage()).toBe(true);
      expect(env.taskStore.get(taskId)?.status).toBe('cancelled');
      expect(env.chat.transcript('lesson').messages[1]).toMatchObject({
        status: 'stopped',
        text: 'Keep this',
      });
    } finally {
      gate.resolve(response('late'));
      await env.cleanup();
    }
  });

  test('an upgrade restores a committed legacy reply but never dispatches a retired tutor command', async () => {
    const provider = makeClient(async () => response('Existing lesson'));
    const env = await chatEnvironment(provider);
    try {
      const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
      await waitFor(() => env.taskStore.get(taskId)?.status === 'succeeded');
      const previous = env.taskStore.get(taskId)!;
      for (const [index, id] of [taskId, 'uncommitted'].entries()) {
        const chat = { ...chatRequest(index + 1).chat, tutor: { intent: 'teach' } };
        await env.taskStore.save({
          ...previous,
          id,
          idempotencyKey: `legacy-${id}`,
          status: 'queued',
          result: null,
          finishedAt: null,
          request: {
            ...previous.request,
            chat: chat as unknown as NonNullable<TaskRecord['request']['chat']>,
          },
        });
      }
      await env.gateway.recover();
      expect(env.taskStore.get(taskId)).toMatchObject({
        status: 'succeeded',
        result: { text: 'Existing lesson' },
      });
      expect(env.taskStore.get('uncommitted')).toMatchObject({
        status: 'failed',
        error: { code: 'llm_interrupted', retryable: false },
      });
      expect(env.chat.transcript('lesson').messages).toHaveLength(2);
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test.each(['queued', 'running', 'awaiting_permission'] as const)(
    'reload indexes %s and reconciles SQL before retry or permission recovery',
    async (status) => {
      const provider = makeClient(async () => response('Unexpected call'));
      const env = await chatEnvironment(provider);
      try {
        const { taskId } = await env.gateway.submitTask('caller', chatRequest(1));
        await waitFor(() => env.taskStore.get(taskId)?.status === 'succeeded');
        const previous = env.taskStore.get(taskId)!;
        await env.gateway.shutdown();
        await env.taskStore.save({ ...previous, status, finishedAt: null, result: null });
        const reopened = await setupEnvironment({
          dataDir: env.dir,
          removeDirOnCleanup: false,
          chatStore: env.store,
          client: provider.client,
        });
        try {
          expect(reopened.chat!.list().sessions[0]?.busy).toBe(true);
          expect(() => reopened.chat!.delete('lesson')).toThrow(/busy/);
          await expect(
            reopened.gateway.submitTask('caller-2', chatRequest(2)),
          ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/busy/) });
          await reopened.gateway.recover();
          expect(reopened.taskStore.get(taskId)).toMatchObject({
            status: 'succeeded',
            result: { text: 'Unexpected call' },
          });
          expect(reopened.chat!.list().sessions[0]?.busy).toBe(false);
          expect(reopened.chat!.transcript('lesson').messages).toHaveLength(2);
          expect(provider.requests).toHaveLength(1);
        } finally {
          await reopened.cleanup();
        }
      } finally {
        await env.cleanup();
      }
    },
  );
});

describe('LlmGateway submission and lifecycle', () => {
  test('accepts, rejects malformed/unauthorized submissions, enforces idempotency and ownership', async () => {
    const deferred = new Deferred<ProviderResponse>();
    const client = makeClient(() => deferred.promise).client;
    const env = await setupEnvironment({ client });
    try {
      await expect(env.gateway.submitTask('unknown', submitRequest())).rejects.toMatchObject({
        code: 'unauthorized',
      });

      const before = env.taskStore.recordCount;
      env.grants.setCallerGrants('caller-no-tools', ['llm.generate']);
      await expect(
        env.gateway.submitTask('caller-no-tools', submitRequest({ tools: { web: true } })),
      ).rejects.toMatchObject({ code: 'unauthorized' });
      await expect(
        env.gateway.submitTask('caller', submitRequest({ deadlineAt: iso(BASE_TIME - 1) })),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(
        env.gateway.submitTask('caller', submitRequest({ budget: { maxWallMs: 0 } as never })),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      expect(env.taskStore.recordCount).toBe(before);

      const request = submitRequest({ idempotencyKey: 'same-key' });
      const accepted = await env.gateway.submitTask('caller', request);
      expect(accepted).toMatchObject({ status: 'queued', deduplicated: false });
      const duplicate = await env.gateway.submitTask('caller', request);
      expect(duplicate).toEqual({
        taskId: accepted.taskId,
        status: duplicate.status,
        deduplicated: true,
      });
      await expect(
        env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: 'same-key',
            messages: [{ role: 'user', content: 'other' }],
          }),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      const otherCaller = await env.gateway.submitTask(
        'caller-2',
        submitRequest({ idempotencyKey: 'same-key' }),
      );
      expect(otherCaller.taskId).not.toBe(accepted.taskId);

      await waitFor(() => env.taskStore.get(accepted.taskId)?.status === 'running');
      const record = await env.gateway.getTask('caller', accepted.taskId);
      expect(record.status).toBe('running');
      await expect(env.gateway.getTask('caller-2', accepted.taskId)).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(env.gateway.cancelTask('caller-2', accepted.taskId)).rejects.toMatchObject({
        code: 'not_found',
      });
      const otherBefore = await env.gateway.getTask('caller-2', otherCaller.taskId);

      const cancelled = await env.gateway.cancelTask('caller', accepted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      const otherAfter = await env.gateway.getTask('caller-2', otherCaller.taskId);
      expect(otherAfter.id).toBe(otherBefore.id);
      expect(otherAfter.createdAt).toBe(otherBefore.createdAt);
      expect(otherAfter.request).toEqual(otherBefore.request);
    } finally {
      await env.cleanup();
    }
  });

  test('routes explicit task routes to the named provider and captures the resolved route', async () => {
    const defaultProvider = makeClient(async () => response('default-reply'));
    const explicitProvider = makeClient(async (request) => {
      expect(request.model).toBe('org/model:latest');
      return response('explicit-reply');
    });
    const env = await setupEnvironment({
      client: defaultProvider.client,
      extraProviders: [{ id: 'p2', type: 'test-fallback', models: [{ id: 'org/model:latest' }] }],
      clients: { p2: explicitProvider.client },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'explicit-route',
          route: { configId: 'p2', model: 'org/model:latest', reasoningLevel: 'high' },
        }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('explicit-reply');
      expect(record.routeSnapshot).toMatchObject({
        configId: 'p2',
        providerType: 'test-fallback',
        model: 'org/model:latest',
        fallbacks: [],
      });
      expect(record.request.route).toEqual({
        configId: 'p2',
        model: 'org/model:latest',
        reasoningLevel: 'high',
      });
      expect(explicitProvider.requests).toHaveLength(1);
      expect(defaultProvider.requests).toHaveLength(0);

      const fallback = await env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'default-route' }),
      );
      await waitFor(() => env.taskStore.get(fallback.taskId)?.status === 'succeeded');
      const fallbackRecord = await env.gateway.getTask('caller', fallback.taskId);
      expect(fallbackRecord.result?.text).toBe('default-reply');
      expect(fallbackRecord.routeSnapshot).toMatchObject({
        configId: 'p1',
        model: 'model-a',
      });
      expect(fallbackRecord.request.route).toBeUndefined();
      expect(defaultProvider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('rejects invalid explicit task routes before provider calls', async () => {
    const healthy = makeClient(async () => response('should-not-run'));
    const env = await setupEnvironment({
      client: healthy.client,
      extraProviders: [
        { id: 'p2', type: 'test-disabled', models: [{ id: 'model-b' }] },
        {
          id: 'p3',
          type: 'test-no-vision',
          models: [{ id: 'model-c' }],
          capabilities: { ...CAPS, vision: false },
        },
        {
          id: 'p4',
          type: 'test-no-tools',
          models: [{ id: 'model-d' }],
          capabilities: { ...CAPS, toolCalling: false },
        },
      ],
    });
    try {
      const before = env.taskStore.recordCount;
      const base = { idempotencyKey: 'bad-route' };
      const invalidRequests: Array<{ patch: Partial<TaskSubmitRequest>; code: string }> = [
        {
          patch: { route: { configId: 'missing', model: 'model-a' } },
          code: 'provider_not_configured',
        },
        { patch: { route: { configId: 'p2', model: 'model-a' } }, code: 'no_compatible_provider' },
        {
          patch: { route: { configId: 'p2', model: 'unknown-model' } },
          code: 'no_compatible_provider',
        },
        {
          patch: {
            route: { configId: 'p3', model: 'model-c' },
            requiredCapabilities: { vision: true },
          },
          code: 'no_compatible_provider',
        },
        { patch: { route: { configId: 'p4', model: 'model-d' } }, code: 'no_compatible_provider' },
        { patch: { route: { configId: 'p1' } as never }, code: 'invalid_request' },
      ];
      for (const [index, entry] of invalidRequests.entries()) {
        await expect(
          env.gateway.submitTask(
            'caller',
            submitRequest({
              ...base,
              idempotencyKey: `${base.idempotencyKey}-${index}`,
              ...entry.patch,
            }),
          ),
        ).rejects.toMatchObject({ code: entry.code });
      }
      const p2 = env.registry.getConfig('p2');
      expect(p2).not.toBeNull();
      if (p2 !== null) env.registry.upsertConfig({ ...p2, enabled: false });
      await expect(
        env.gateway.submitTask(
          'caller',
          submitRequest({ route: { configId: 'p2', model: 'model-b' } }),
        ),
      ).rejects.toMatchObject({ code: 'provider_not_configured' });

      env.grants.setCallerGrants('caller-no-tools', ['llm.generate']);
      await expect(
        env.gateway.submitTask(
          'caller-no-tools',
          submitRequest({
            route: { configId: 'p1', model: 'model-a' },
            tools: { web: true },
          }),
        ),
      ).rejects.toMatchObject({ code: 'unauthorized' });
      expect(healthy.requests).toHaveLength(0);
      expect(env.taskStore.recordCount).toBe(before);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps an explicit task route when routing changes while the task runs', async () => {
    const held = new Deferred<ProviderResponse>();
    const explicitProvider = makeClient(() => held.promise);
    const defaultProvider = makeClient(async () => response('new-default-reply'));
    const env = await setupEnvironment({
      client: defaultProvider.client,
      extraProviders: [{ id: 'p2', type: 'test-fallback', models: [{ id: 'model-b' }] }],
      clients: { p2: explicitProvider.client },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'route-captured',
          route: { configId: 'p2', model: 'model-b' },
        }),
      );
      await waitFor(
        () =>
          explicitProvider.requests.length === 1 &&
          env.taskStore.get(submitted.taskId)?.status === 'running',
        'explicit route dispatch',
      );
      env.routing.defaultRoute = {
        configId: 'p1',
        model: 'model-a',
        toolPolicy: toolPolicy({ coreTools: true }),
      };
      env.routing.purposes = {};
      held.resolve(response('captured-reply'));
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('captured-reply');
      expect(record.routeSnapshot).toMatchObject({
        configId: 'p2',
        model: 'model-b',
      });
      expect(defaultProvider.requests).toHaveLength(0);

      const next = await env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'route-after-change' }),
      );
      await waitFor(() => env.taskStore.get(next.taskId)?.status === 'succeeded');
      const nextRecord = await env.gateway.getTask('caller', next.taskId);
      expect(nextRecord.result?.text).toBe('new-default-reply');
      expect(nextRecord.routeSnapshot).toMatchObject({ configId: 'p1', model: 'model-a' });
      expect(defaultProvider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('serializes concurrent duplicate submissions by idempotency key', async () => {
    const provider = makeClient(async () => response('concurrent-ok'));
    const env = await setupEnvironment({ client: provider.client });
    try {
      const request = submitRequest({ idempotencyKey: 'concurrent-key' });
      const [first, second] = await Promise.all([
        env.gateway.submitTask('caller', request),
        env.gateway.submitTask('caller', request),
      ]);
      expect(first.deduplicated).toBe(false);
      expect(second).toEqual({
        taskId: first.taskId,
        status: second.status,
        deduplicated: true,
      });
      await waitFor(() => env.taskStore.get(first.taskId)?.status === 'succeeded');
      expect(provider.requests).toHaveLength(1);
      expect(env.taskStore.recordCount).toBe(1);
      await expect(
        env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: 'concurrent-key',
            messages: [{ role: 'user', content: 'different' }],
          }),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      await env.cleanup();
    }
  });

  test('bounds the pending submission serialization queue', async () => {
    const provider = makeClient(async () => response('bounded-ok'));
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: { maxPendingSubmissions: 2 },
    });
    try {
      const release = new Deferred<void>();
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let blocked = false;
      env.taskStore.save = async (record) => {
        if (!blocked && record.status === 'queued') {
          blocked = true;
          await release.promise;
        }
        await originalSave(record);
      };
      const first = env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'bounded-1' }),
      );
      await waitFor(() => blocked);
      const second = env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'bounded-2' }),
      );
      await expect(
        env.gateway.submitTask('caller', submitRequest({ idempotencyKey: 'bounded-3' })),
      ).rejects.toMatchObject({ code: 'queue_full', retryable: true });

      release.resolve();
      const accepted = await Promise.all([first, second]);
      expect(accepted.map((result) => result.deduplicated)).toEqual([false, false]);
      await waitFor(() =>
        accepted.every((result) => env.taskStore.get(result.taskId)?.status === 'succeeded'),
      );
      const third = await env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'bounded-3' }),
      );
      expect(third.deduplicated).toBe(false);
      await waitFor(() => env.taskStore.get(third.taskId)?.status === 'succeeded');
    } finally {
      await env.cleanup();
    }
  });

  test('rejects a new submission immediately after shutdown while an earlier submit is blocked', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-shutdown-submit-'));
    const env = await setupEnvironment({
      client: makeClient(async () => response('blocked-first')).client,
      dataDir,
      removeDirOnCleanup: false,
      gatewayExtras: { queueCapacity: 4, queueConcurrency: 1 },
    });
    try {
      const release = new Deferred<void>();
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let blocked = false;
      env.taskStore.save = async (record) => {
        if (!blocked && record.status === 'queued') {
          blocked = true;
          await release.promise;
        }
        await originalSave(record);
      };
      const first = env.gateway.submitTask(
        'caller',
        submitRequest({ idempotencyKey: 'shutdown-blocked' }),
      );
      await waitFor(() => blocked);
      const shutdown = env.gateway.shutdown();
      const late = env.gateway
        .submitTask('caller', submitRequest({ idempotencyKey: 'shutdown-late' }))
        .catch((error: unknown) => error);
      const outcome = await Promise.race([late, flushImmediate().then(() => 'pending' as const)]);
      expect(outcome).toMatchObject({ code: 'llm_cancelled' });

      release.resolve();
      const accepted = await first;
      await shutdown;
      expect(accepted).toMatchObject({ status: 'queued', deduplicated: false });
      expect(env.taskStore.get(accepted.taskId)?.status).toBe('queued');
      expect(env.taskStore.list().some((record) => record.idempotencyKey === 'shutdown-late')).toBe(
        false,
      );
    } finally {
      await env.cleanup();
    }
  });

  test('cancelling a retrying task keeps its idempotency key bound to the cancelled task', async () => {
    const provider = makeClient(async () => {
      throw providerError('llm_rate_limited', 'slow down', { retryable: true });
    });
    const env = await setupEnvironment({
      client: provider.client,
      retry: { maxAttempts: 3, initialBackoffMs: 100, multiplier: 2, jitterRatio: 0 },
    });
    try {
      const request = submitRequest({ idempotencyKey: 'retry-cancel-key' });
      const submitted = await env.gateway.submitTask('caller', request);
      await waitFor(
        () =>
          env.gateway.queue.stats.retryTimers === 1 &&
          env.taskStore.get(submitted.taskId)?.status === 'queued' &&
          env.taskStore.get(submitted.taskId)?.error?.code === 'llm_rate_limited',
        'retry backoff',
      );
      expect(provider.requests).toHaveLength(1);
      expect(env.scheduler.delays()).toContain(100);

      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      expect(env.gateway.queue.stats).toMatchObject({
        queued: 0,
        active: 0,
        retryTimers: 0,
        delayed: 0,
      });
      expect(env.scheduler.delays()).not.toContain(100);

      const replay = await env.gateway.submitTask('caller', request);
      expect(replay).toEqual({
        taskId: submitted.taskId,
        status: 'cancelled',
        deduplicated: true,
      });
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('publishes status and permission events and keeps private logs free of payloads', async () => {
    const pending = new Deferred<ProviderResponse>();
    const client = makeClient(() => pending.promise).client;
    const env = await setupEnvironment({
      client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ unmatched: 'ask', coreTools: true, preapproved: [] }),
        },
        purposes: {},
      },
    });
    // Use a fresh gateway so the request hook is observed by the test engine.
    await env.cleanup();

    const created = new Deferred<ProviderResponse>();
    const client2 = makeClient(async (request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_echo', arguments: { text: 'tool-secret' } }],
        });
      }
      expect(request.messages.some((message) => message.role === 'tool')).toBe(true);
      return created.promise;
    }).client;
    const env2 = await setupEnvironment({
      client: client2,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ unmatched: 'ask', coreTools: true, preapproved: [] }),
        },
        purposes: {},
      },
    });
    try {
      let permissionRequest: import('@ophinion/protocol/llm').PermissionRequest | null = null;
      env2.permissions.subscribe((event) => {
        if (event.kind === 'request_created') permissionRequest = event.request;
      });
      const submitted = await env2.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () =>
          permissionRequest !== null || env2.taskStore.get(submitted.taskId)?.status === 'failed',
      );
      expect(permissionRequest).not.toBeNull();
      const req =
        permissionRequest as unknown as import('@ophinion/protocol/llm').PermissionRequest;
      await waitFor(() => env2.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      await expect(
        env2.gateway.respondToPermission('caller-2', {
          requestId: req.id,
          decision: 'allow',
        }),
      ).rejects.toMatchObject({ code: 'unauthorized' });
      await env2.gateway.respondToPermission('caller', {
        requestId: req.id,
        decision: 'allow',
        scope: 'task',
      });
      await waitFor(() => env2.taskStore.get(submitted.taskId)?.status === 'running');
      created.resolve(response('final-answer'));
      await waitFor(() => env2.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env2.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('final-answer');
      expect(record.permissionSummary).toMatchObject({ requested: 1, allowed: 1 });
      expect(record.toolCalls.total).toBe(1);
      expect(record.toolCalls.events[0]).toMatchObject({
        name: 'core_echo',
        status: 'succeeded',
      });
      const events = env2.gateway.taskEvents(submitted.taskId, 'caller');
      expect(events.events.some((event) => event.kind === 'permission_requested')).toBe(true);
      expect(events.events.some((event) => event.kind === 'tool_call_finished')).toBe(true);
      const serializedLogs = JSON.stringify(env2.logs);
      expect(serializedLogs).not.toContain('tool-secret');
      expect(serializedLogs).not.toContain('prompt-secret');
      expect(serializedLogs).not.toContain('echo:tool-secret');
    } finally {
      await env2.cleanup();
    }
  });
});

describe('LlmGateway model tool loop', () => {
  test('round-trips granted tools, rejects unknown/invalid/unauthorized calls, recovers, truncates results and audits metadata', async () => {
    const seenResults: string[] = [];
    const scripted = makeClient(async (request, attempt) => {
      const toolMessages = request.messages.filter((message) => message.role === 'tool');
      for (const message of toolMessages) seenResults.push(message.content);
      switch (attempt) {
        case 1:
          return response('', {
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'hello' } }],
          });
        case 2:
          return response('', {
            finishReason: 'tool_calls',
            toolCalls: [
              { id: 'c2', name: 'core_missing', arguments: {} },
              { id: 'c3', name: 'core_echo', arguments: { text: 7 } },
              { id: 'c4', name: 'core_blocked', arguments: { text: 'x' } },
            ],
          });
        case 3:
          return response('', {
            finishReason: 'tool_calls',
            toolCalls: [{ id: 'c5', name: 'core_big', arguments: { text: 'x' } }],
          });
        default:
          return response('recovered');
      }
    }).client;
    const e2 = await setupEnvironment({
      client: scripted,
      resultCapBytes: 128,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: ['echo', 'big'],
            preapproved: [
              { kind: 'tool', name: 'echo' },
              { kind: 'tool', name: 'big' },
            ],
          }),
        },
        purposes: {},
      },
      tools: [
        coreTool('echo', (input) => ({ content: `echo:${(input as { text: string }).text}` })),
        coreTool('big', () => ({ content: 'x'.repeat(4000) })),
        coreTool('blocked', () => ({ content: 'never' })),
      ],
      grantsSetup: (grants) => {
        grants.setRouteGrants('default', { coreTools: ['echo', 'big'] });
      },
    });
    try {
      const submitted = await e2.gateway.submitTask('caller', submitRequest());
      await waitFor(() => e2.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await e2.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('recovered');
      expect(record.toolCalls.total).toBe(5);
      const statuses = record.toolCalls.events.map((event) => event.status);
      expect(statuses).toEqual(['succeeded', 'failed', 'failed', 'denied', 'succeeded']);
      const allMessages = seenResults.join('\n');
      expect(allMessages).toContain('echo:hello');
      expect(allMessages).toContain('not_found');
      expect(allMessages).toContain('invalid_request');
      expect(allMessages).toContain('unauthorized');
      expect(allMessages).toContain('[truncated');
      expect(JSON.stringify(e2.logs)).not.toContain('hello');
      expect(JSON.stringify(e2.logs)).not.toContain('x'.repeat(200));
      expect(JSON.stringify(record.toolCalls.events)).not.toContain('hello');
    } finally {
      await e2.cleanup();
    }
  });

  test('fails with llm_tool_limit when the model keeps calling tools', async () => {
    const client = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c', name: 'core_echo', arguments: { text: 'loop' } }],
      }),
    ).client;
    const env = await setupEnvironment({ client, maxToolCalls: 2 });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_tool_limit');
      expect(record.toolCalls.total).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  test('pauses for permission and resumes on deny and timeout, and cancels pending waits', async () => {
    const denyClient = makeClient(async (request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'denied' } }],
        });
      }
      const denied = request.messages.find((message) => message.role === 'tool');
      expect(denied?.content).toContain('[permission_denied]');
      return response('after-deny');
    }).client;
    const env = await setupEnvironment({
      client: denyClient,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            unmatched: 'ask',
            coreTools: true,
            denyMessage: 'not allowed now',
            preapproved: [],
          }),
        },
        purposes: {},
      },
    });
    try {
      let pending: import('@ophinion/protocol/llm').PermissionRequest | null = null;
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending = event.request;
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending !== null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      const request = pending as unknown as import('@ophinion/protocol/llm').PermissionRequest;
      await env.gateway.respondToPermission('caller', {
        requestId: request.id,
        decision: 'deny',
        message: 'no',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('after-deny');
      expect(record.permissionSummary).toMatchObject({ requested: 1, denied: 1 });
    } finally {
      await env.cleanup();
    }

    const timeoutClient = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'x' } }],
      }),
    ).client;
    const timeoutEnv = await setupEnvironment({
      client: timeoutClient,
      permissionTimeoutMs: 50,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ unmatched: 'ask', coreTools: true, preapproved: [] }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await timeoutEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => timeoutEnv.taskStore.get(submitted.taskId)?.status === 'awaiting_permission',
      );
      const delay = timeoutEnv.scheduler.runMin();
      expect(delay).not.toBeNull();
      await waitFor(() => timeoutEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await timeoutEnv.gateway.getTask('caller', submitted.taskId);
      expect(['llm_permission_timeout', 'llm_timeout']).toContain(record.error?.code);
    } finally {
      await timeoutEnv.cleanup();
    }

    const cancelClient = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'x' } }],
      }),
    ).client;
    const cancelEnv = await setupEnvironment({
      client: cancelClient,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ unmatched: 'ask', coreTools: true, preapproved: [] }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await cancelEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => cancelEnv.taskStore.get(submitted.taskId)?.status === 'awaiting_permission',
      );
      const cancelled = await cancelEnv.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelEnv.permissions.pendingCount()).toBe(0);
    } finally {
      await cancelEnv.cleanup();
    }
  });

  test('deadline aborts an in-flight tool and fails with llm_timeout', async () => {
    const toolSignal: { current: AbortSignal | null } = { current: null };
    const hangingTool = coreTool('hang', async (_input, context) => {
      toolSignal.current = context.signal;
      return new Promise(() => undefined);
    });
    const env = await setupEnvironment({
      tools: [hangingTool],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: true,
            preapproved: [{ kind: 'tool', name: 'hang' }],
          }),
        },
        purposes: {},
      },
      client: makeClient(async () =>
        response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c', name: 'core_hang', arguments: { text: 'wait' } }],
        }),
      ).client,
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 100 }, deadlineAt: iso(BASE_TIME + 100) }),
      );
      await waitFor(() => toolSignal.current !== null);
      expect(toolSignal.current?.aborted).toBe(false);
      const delay = env.scheduler.runMin();
      expect(delay).toBe(100);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_timeout');
      expect(toolSignal.current?.aborted).toBe(true);
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway budgets, retry, fallback and structured output', () => {
  test('enforces token budget, unknown usage and daily spending cap', async () => {
    const budgetClient = makeClient(async () =>
      response('answer', { usage: usage({ outputTokens: 100 }) }),
    ).client;
    const env = await setupEnvironment({
      client: budgetClient,
      models: [{ id: 'model-a', pricing: { inputPerMillion: 1, outputPerMillion: 1 } }],
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 60_000, maxOutputTokens: 10 } }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
    } finally {
      await env.cleanup();
    }

    const capClient = makeClient(async () =>
      response('ok', {
        usage: usage({ costUsd: 0.01, costKnown: true }),
      }),
    ).client;
    const capEnv = await setupEnvironment({
      client: capClient,
      models: [{ id: 'model-a', pricing: { inputPerMillion: 1, outputPerMillion: 1 } }],
      spendingCap: { period: 'daily', capUsd: 0.01 },
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const first = await capEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => capEnv.taskStore.get(first.taskId)?.status === 'succeeded');
      await expect(capEnv.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      capEnv.clock.now += 24 * 60 * 60 * 1000;
      const next = await capEnv.gateway.submitTask(
        'caller',
        submitRequest({ deadlineAt: iso(capEnv.clock.now + 60_000) }),
      );
      await waitFor(() => capEnv.taskStore.get(next.taskId)?.status === 'succeeded');
    } finally {
      await capEnv.cleanup();
    }

    const unknownPricingFree = await setupEnvironment({
      client: makeClient(async () =>
        response('ok', { usage: usage({ costUsd: null, costKnown: false }) }),
      ).client,
    });
    try {
      const submitted = await unknownPricingFree.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => unknownPricingFree.taskStore.get(submitted.taskId)?.status === 'succeeded',
      );
      const record = await unknownPricingFree.gateway.getTask('caller', submitted.taskId);
      expect(record.usage).toMatchObject({ costKnown: false, costUsd: null });
    } finally {
      await unknownPricingFree.cleanup();
    }
  });

  test('retries transient failures with backoff and falls back only before output or tool calls', async () => {
    const retryClient = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        throw providerError('llm_rate_limited', 'slow down', { retryable: true });
      }
      return response('retried');
    }).client;
    const retryEnv = await setupEnvironment({
      client: retryClient,
      retry: { maxAttempts: 3, initialBackoffMs: 100, multiplier: 2, jitterRatio: 0 },
    });
    try {
      const submitted = await retryEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => retryEnv.taskStore.get(submitted.taskId)?.error?.code === 'llm_rate_limited',
      );
      retryEnv.clock.now += 100;
      const delay = retryEnv.scheduler.runMin();
      expect(delay).toBe(100);
      await waitFor(() => retryEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await retryEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('retried');
      expect(record.attempts).toBe(2);
    } finally {
      await retryEnv.cleanup();
    }

    const primary = makeClient(async () => {
      throw providerError('llm_unavailable', 'down', { retryable: true });
    });
    const fallback = makeClient(async () => response('from-fallback'));
    const fallbackEnv = await setupEnvironment({
      client: primary.client,
      extraProviders: [{ id: 'p2', type: 'test-fallback', models: [{ id: 'model-b' }] }],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true }),
          fallback: [{ configId: 'p2', model: 'model-b' }],
        },
        purposes: {},
      },
      clients: { p2: fallback.client },
      retry: { maxAttempts: 1, initialBackoffMs: 100, jitterRatio: 0 },
    });
    try {
      const submitted = await fallbackEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => fallbackEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await fallbackEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('from-fallback');
      expect(primary.requests).toHaveLength(1);
      expect(fallback.requests).toHaveLength(1);
    } finally {
      await fallbackEnv.cleanup();
    }

    const sideEffectPrimary = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'side-effect' } }],
        });
      }
      throw providerError('llm_unavailable', 'down', { retryable: true });
    });
    const sideEffectFallback = makeClient(async () => response('should-not-run'));
    const sideEffectEnv = await setupEnvironment({
      client: sideEffectPrimary.client,
      extraProviders: [{ id: 'p2', type: 'test-fallback', models: [{ id: 'model-b' }] }],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true }),
          fallback: [{ configId: 'p2', model: 'model-b' }],
        },
        purposes: {},
      },
      clients: { p2: sideEffectFallback.client },
      retry: { maxAttempts: 1, initialBackoffMs: 100, jitterRatio: 0 },
    });
    try {
      const submitted = await sideEffectEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => sideEffectEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      expect(sideEffectFallback.requests).toHaveLength(0);
      const record = await sideEffectEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_unavailable');
    } finally {
      await sideEffectEnv.cleanup();
    }
  });

  test('validates structured output and performs bounded schema repair', async () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const client = makeClient(async (request, attempt) => {
      if (attempt === 1) return response('{"answer":1}');
      const repairPrompt = request.messages[request.messages.length - 1]?.content ?? '';
      expect(repairPrompt).toContain('Return only corrected JSON');
      return response('{"answer":"fixed"}');
    }).client;
    const env = await setupEnvironment({ client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ responseSchema: schema }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.structured).toEqual({ answer: 'fixed' });
    } finally {
      await env.cleanup();
    }

    const invalidClient = makeClient(async () => response('{"answer":1}')).client;
    const invalidEnv = await setupEnvironment({ client: invalidClient });
    try {
      const submitted = await invalidEnv.gateway.submitTask(
        'caller',
        submitRequest({ responseSchema: schema }),
      );
      await waitFor(() => invalidEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await invalidEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_invalid_output');
    } finally {
      await invalidEnv.cleanup();
    }
  });
});

describe('LlmGateway error mapping and redaction', () => {
  test('redacts secrets and returns stable provider/internal envelopes', async () => {
    const secret = 'super-secret-token';
    const env = await setupEnvironment({
      client: makeClient(async () => {
        throw providerError('llm_auth_failed', `bad key ${secret}`, { retryable: false });
      }).client,
      gatewayExtras: { redactionSecrets: [secret] },
      retry: { maxAttempts: 1, jitterRatio: 0 },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_auth_failed');
      expect(record.error?.retryable).toBe(false);
      expect(record.error?.message).not.toContain(secret);
      expect(JSON.stringify(env.logs)).not.toContain(secret);
      expect(JSON.stringify(record)).not.toContain(secret);
    } finally {
      await env.cleanup();
    }

    const internalEnv = await setupEnvironment({
      client: makeClient(async () => {
        throw new Error('boom /home/voiduser/private/path');
      }).client,
      retry: { maxAttempts: 1, jitterRatio: 0 },
    });
    try {
      const submitted = await internalEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => internalEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await internalEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('internal');
      expect(record.error?.message).not.toContain('/home/voiduser');
      expect(record.error?.message).not.toContain('stack');
    } finally {
      await internalEnv.cleanup();
    }
  });
});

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
  private readonly listeners = new Set<(chunk: string | Uint8Array) => void>();
  onData(listener: (chunk: string | Uint8Array) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(chunk: string | Uint8Array): void {
    for (const listener of [...this.listeners]) listener(chunk);
  }
}

class FakeChild implements HarnessChild {
  readonly stdin = new FakeWritable();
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
  kill(): boolean {
    this.exit(null, 'SIGTERM');
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exitListeners]) listener(code, signal);
  }
}

class FakePort implements ProcessPort {
  platform: NodeJS.Platform = 'linux';
  readonly spawns: {
    command: string;
    args: string[];
    options: ProcessSpawnOptions;
    child: FakeChild;
  }[] = [];
  readonly kills: { pid: number; signal: NodeJS.Signals | 0 }[] = [];
  onSpawn: ((record: this['spawns'][number]) => void) | undefined;
  private nextPid = 3000;
  spawn(command: string, args: readonly string[], options: ProcessSpawnOptions): HarnessChild {
    const child = new FakeChild(this.nextPid);
    this.nextPid += 1;
    const record = { command, args: [...args], options, child };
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

async function setupHarnessEnvironment(
  port: FakePort,
  options: {
    toolPolicy?: ToolPolicy;
    grants?: Parameters<typeof setupEnvironment>[0] extends never
      ? never
      : (grants: GrantStore) => void;
    maxToolCalls?: number;
    models?: { id: string }[];
    capabilities?: ProviderCapabilities;
    extraGateway?: Partial<LlmGatewayOptions>;
  } = {},
): Promise<TestEnvironment> {
  const env = await setupEnvironment({
    providerType: 'claude-code',
    capabilities: options.capabilities ?? HARNESS_CAPS,
    models: options.models ?? [{ id: 'claude-model' }],
    routing: {
      defaultRoute: {
        configId: 'p1',
        model: options.models?.[0]?.id ?? 'claude-model',
        toolPolicy: options.toolPolicy ?? toolPolicy({ harnessTier: 'workspace', coreTools: true }),
      },
      purposes: {},
    },
    grantsSetup: (grants) => {
      grants.setRouteGrants('default', { coreTools: true, harnessTier: 'workspace' });
      options.grants?.(grants);
    },
    maxToolCalls: options.maxToolCalls,
    gatewayExtras: {
      harnessRunDeps: { port, killGraceMs: 25 },
      harnessAdapters: { 'claude-code': createClaudeCodeAdapter({ command: 'claude-test' }) },
      ...options.extraGateway,
    },
  });
  // Register the harness provider config after the registry is created by setupEnvironment.
  env.registry.upsertConfig({
    id: 'p1',
    type: 'claude-code',
    label: 'Claude',
    enabled: true,
    settings: { baseUrl: TEST_BASE_URL },
    tools: { enabled: true, disabledTools: [] },
  });
  await env.registry.refreshCatalog('p1');
  return env;
}

describe('LlmGateway harness loop observation', () => {
  test('routes native permission requests through awaiting_policy and passes preapprovals natively', async () => {
    const port = new FakePort();
    const responses: unknown[] = [];
    port.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('control_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'result', result: 'harness-done' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'permission_request',
          id: 'perm-1',
          tool_name: 'Bash',
          input: { command: 'echo secret-arg' },
        });
      });
    };
    const env = await setupHarnessEnvironment(port, {
      toolPolicy: toolPolicy({
        harnessTier: 'workspace',
        coreTools: true,
        unmatched: 'ask',
        preapproved: [{ kind: 'tool', name: 'Read' }],
      }),
    });
    try {
      const pending: import('@ophinion/protocol/llm').PermissionRequest[] = [];
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending.push(event.request);
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending.length > 0);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      expect(port.spawns[0]?.options.cwd).toContain('workspaces');
      expect(port.spawns[0]?.args).toContain('Read');
      await env.gateway.respondToPermission('caller', {
        requestId: pending[0]!.id,
        decision: 'allow',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('harness-done');
      expect(responses[0]).toMatchObject({
        response: { request_id: 'perm-1', response: { behavior: 'allow' } },
      });
      expect(JSON.stringify(env.logs)).not.toContain('secret-arg');
      expect(env.workspaces.listHandles()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  test('denies unmatched harness permission under deny policy with a non-blank message', async () => {
    const port = new FakePort();
    const responses: unknown[] = [];
    port.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('control_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'result', result: 'denied-done' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'permission_request',
          id: 'perm-deny',
          tool_name: 'Bash',
          input: { command: 'rm' },
        });
      });
    };
    const env = await setupHarnessEnvironment(port, {
      toolPolicy: toolPolicy({ harnessTier: 'workspace', coreTools: true, unmatched: 'deny' }),
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(responses[0]).toMatchObject({
        response: {
          request_id: 'perm-deny',
          response: { behavior: 'deny' },
        },
      });
      const denyResponse = responses[0] as { response: { response: { message?: string } } };
      expect(denyResponse.response.response.message?.trim().length).toBeGreaterThan(0);
    } finally {
      await env.cleanup();
    }
  });

  test('enforces harness tool-call cap, deadline kill and cancellation kill', async () => {
    const capPort = new FakePort();
    capPort.onSpawn = (record) => {
      queueMicrotask(() => {
        for (let index = 0; index < 4; index += 1) {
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
    const capEnv = await setupHarnessEnvironment(capPort, { maxToolCalls: 2 });
    try {
      const submitted = await capEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => capEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await capEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_tool_limit');
    } finally {
      await capEnv.cleanup();
    }

    const hangPort = new FakePort();
    const hangEnv = await setupHarnessEnvironment(hangPort);
    try {
      const submitted = await hangEnv.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 100 }, deadlineAt: iso(BASE_TIME + 100) }),
      );
      await waitFor(() => hangPort.spawns.length > 0);
      hangEnv.scheduler.runMin();
      await waitFor(() => hangEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await hangEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_timeout');
      expect(hangPort.kills.some((kill) => kill.signal === 'SIGTERM')).toBe(true);
    } finally {
      await hangEnv.cleanup();
    }

    const cancelPort2 = new FakePort();
    const cancelEnv = await setupHarnessEnvironment(cancelPort2);
    try {
      const submitted = await cancelEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => cancelPort2.spawns.length > 0);
      const cancelled = await cancelEnv.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelPort2.kills.some((kill) => kill.signal === 'SIGTERM')).toBe(true);
    } finally {
      await cancelEnv.cleanup();
    }
  });
});

function contentDeltas(events: readonly TaskContentEvent[]): TaskContentDeltaEvent[] {
  return events.filter((event): event is TaskContentDeltaEvent => event.type === 'delta');
}

function contentSegments(events: readonly TaskContentEvent[]): TaskContentSegmentEvent[] {
  return events.filter((event): event is TaskContentSegmentEvent => event.type === 'segment_start');
}

describe('LlmGateway streaming content observation', () => {
  test('streams text and displayable reasoning with segment identity and redaction', async () => {
    const secret = 'stream-secret-token';
    const seen: TaskContentEvent[] = [];
    const provider = makeClient(async (request, _attempt, options) => {
      expect(request.stream).toBe(true);
      expect(typeof options?.onEvent).toBe('function');
      options?.onEvent?.({ type: 'reasoning_delta', text: `plan ${secret}` });
      options?.onEvent?.({ type: 'output_delta', text: 'Hel' });
      options?.onEvent?.({ type: 'output_delta', text: 'lo' });
      return response('Hello');
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true, reasoningStream: true },
      gatewayExtras: {
        onTaskContent: (event) => seen.push(event),
        redactionSecrets: [secret],
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('Hello');
      const deltas = contentDeltas(seen);
      expect(deltas.map((delta) => [delta.kind, delta.delta])).toEqual([
        ['reasoning', 'plan [redacted]'],
        ['text', 'Hel'],
        ['text', 'lo'],
      ]);
      expect(deltas.every((delta) => delta.attempt === 1 && delta.segment === 1)).toBe(true);
      expect(contentSegments(seen)).toEqual([
        { type: 'segment_start', taskId: submitted.taskId, attempt: 1, segment: 1 },
      ]);
      expect(
        deltas
          .filter((delta) => delta.kind === 'text')
          .map((delta) => delta.delta)
          .join(''),
      ).toBe(record.result?.text);
      expect(JSON.stringify(record)).not.toContain(secret);
      expect(JSON.stringify(env.logs)).not.toContain(secret);
    } finally {
      await env.cleanup();
    }
  });

  test('starts a new segment for each tool-loop continuation', async () => {
    const seen: TaskContentEvent[] = [];
    const provider = makeClient(async (request, attempt, options) => {
      expect(request.stream).toBe(true);
      if (attempt === 1) {
        options?.onEvent?.({ type: 'output_delta', text: 'draft ' });
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'x' } }],
        });
      }
      options?.onEvent?.({ type: 'output_delta', text: 'final' });
      return response('final');
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true },
      gatewayExtras: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('final');
      expect(contentSegments(seen).map((segment) => segment.segment)).toEqual([1, 2]);
      const deltas = contentDeltas(seen);
      expect(deltas.map((delta) => [delta.segment, delta.delta])).toEqual([
        [1, 'draft '],
        [2, 'final'],
      ]);
      const finalSegmentText = deltas
        .filter((delta) => delta.segment === 2 && delta.kind === 'text')
        .map((delta) => delta.delta)
        .join('');
      expect(finalSegmentText).toBe(record.result?.text);
      expect(provider.requests).toHaveLength(2);
    } finally {
      await env.cleanup();
    }
  });

  test('starts a new segment for structured-output repair', async () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const seen: TaskContentEvent[] = [];
    const provider = makeClient(async (request, attempt, options) => {
      expect(request.stream).toBe(true);
      if (attempt === 1) {
        options?.onEvent?.({ type: 'output_delta', text: '{"answer":1}' });
        return response('{"answer":1}');
      }
      options?.onEvent?.({ type: 'output_delta', text: '{"answer":"fixed"}' });
      return response('{"answer":"fixed"}');
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true },
      gatewayExtras: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ responseSchema: schema }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.structured).toEqual({ answer: 'fixed' });
      expect(record.result?.text).toBe('{"answer":"fixed"}');
      expect(contentSegments(seen).map((segment) => segment.segment)).toEqual([1, 2]);
      const deltas = contentDeltas(seen);
      expect(deltas.map((delta) => [delta.segment, delta.delta])).toEqual([
        [1, '{"answer":1}'],
        [2, '{"answer":"fixed"}'],
      ]);
      expect(
        deltas
          .filter((delta) => delta.segment === 2 && delta.kind === 'text')
          .map((delta) => delta.delta)
          .join(''),
      ).toBe(record.result?.text);
      expect(provider.requests).toHaveLength(2);
    } finally {
      await env.cleanup();
    }
  });

  test('starts a new segment for fallback and retry attempts', async () => {
    const fallbackSeen: TaskContentEvent[] = [];
    const primary = makeClient(async (_request, _attempt, options) => {
      options?.onEvent?.({ type: 'output_delta', text: 'bad ' });
      throw providerError('llm_unavailable', 'down', { retryable: true });
    });
    const fallback = makeClient(async (request, _attempt, options) => {
      expect(request.model).toBe('model-b');
      options?.onEvent?.({ type: 'output_delta', text: 'good' });
      return response('good');
    });
    const fallbackEnv = await setupEnvironment({
      client: primary.client,
      capabilities: { ...CAPS, streaming: true },
      extraProviders: [
        {
          id: 'p2',
          type: 'test-fallback',
          models: [{ id: 'model-b' }],
          capabilities: { ...CAPS, streaming: true },
        },
      ],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true }),
          fallback: [{ configId: 'p2', model: 'model-b' }],
        },
        purposes: {},
      },
      clients: { p2: fallback.client },
      retry: { maxAttempts: 1, initialBackoffMs: 100, jitterRatio: 0 },
      gatewayExtras: { onTaskContent: (event) => fallbackSeen.push(event) },
    });
    try {
      const submitted = await fallbackEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => fallbackEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await fallbackEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('good');
      expect(contentSegments(fallbackSeen).map((segment) => segment.segment)).toEqual([1, 2]);
      expect(
        contentDeltas(fallbackSeen).map((delta) => [delta.attempt, delta.segment, delta.delta]),
      ).toEqual([
        [1, 1, 'bad '],
        [1, 2, 'good'],
      ]);
    } finally {
      await fallbackEnv.cleanup();
    }

    const retrySeen: TaskContentEvent[] = [];
    const retryProvider = makeClient(async (_request, attempt, options) => {
      if (attempt === 1) {
        options?.onEvent?.({ type: 'output_delta', text: 'first ' });
        throw providerError('llm_unavailable', 'down', { retryable: true });
      }
      options?.onEvent?.({ type: 'output_delta', text: 'second' });
      return response('second');
    });
    const retryEnv = await setupEnvironment({
      client: retryProvider.client,
      capabilities: { ...CAPS, streaming: true },
      retry: { maxAttempts: 2, initialBackoffMs: 100, jitterRatio: 0 },
      gatewayExtras: { onTaskContent: (event) => retrySeen.push(event) },
    });
    try {
      const submitted = await retryEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () =>
          retryEnv.gateway.queue.stats.retryTimers === 1 &&
          retryEnv.taskStore.get(submitted.taskId)?.error?.code === 'llm_unavailable',
        'retry backoff',
      );
      retryEnv.clock.now += 100;
      expect(retryEnv.scheduler.runMin()).toBe(100);
      await waitFor(() => retryEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await retryEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('second');
      expect(record.attempts).toBe(2);
      expect(
        contentSegments(retrySeen).map((segment) => [segment.attempt, segment.segment]),
      ).toEqual([
        [1, 1],
        [2, 1],
      ]);
      expect(
        contentDeltas(retrySeen).map((delta) => [delta.attempt, delta.segment, delta.delta]),
      ).toEqual([
        [1, 1, 'first '],
        [2, 1, 'second'],
      ]);
    } finally {
      await retryEnv.cleanup();
    }
  });

  test('reconciles empty terminal tool-loop turn with the final segment', async () => {
    const seen: TaskContentEvent[] = [];
    const provider = makeClient(async (request, attempt, options) => {
      expect(request.stream).toBe(true);
      if (attempt === 1) {
        options?.onEvent?.({ type: 'output_delta', text: 'draft ' });
        return response('draft ', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'x' } }],
        });
      }
      return response('');
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true },
      gatewayExtras: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(contentSegments(seen).map((segment) => segment.segment)).toEqual([1, 2]);
      const finalSegmentText = contentDeltas(seen)
        .filter((delta) => delta.segment === 2 && delta.kind === 'text')
        .map((delta) => delta.delta)
        .join('');
      expect(finalSegmentText).toBe('');
      expect(record.result?.text).toBe(finalSegmentText);
      expect(provider.requests).toHaveLength(2);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps non-streaming providers final-only', async () => {
    const seen: TaskContentEvent[] = [];
    const provider = makeClient(async (request, _attempt, options) => {
      expect(request.stream).toBeUndefined();
      expect(options?.onEvent).toBeUndefined();
      return response('plain');
    });
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('plain');
      expect(contentDeltas(seen)).toEqual([]);
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway harness streaming observation', () => {
  test('forwards live harness output and reasoning before completion', async () => {
    const seen: TaskContentEvent[] = [];
    const port = new FakePort();
    let liveDeltasBeforeResult = 0;
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'plan ' },
          },
        });
        emitLine(record.child, {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } },
        });
        liveDeltasBeforeResult = contentDeltas(seen).length;
        emitLine(record.child, { type: 'result', result: 'Hi' });
        record.child.exit(0, null);
      });
    };
    const env = await setupHarnessEnvironment(port, {
      capabilities: { ...HARNESS_CAPS, streaming: true, reasoningStream: true },
      extraGateway: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('Hi');
      expect(liveDeltasBeforeResult).toBe(2);
      expect(contentDeltas(seen).map((delta) => [delta.kind, delta.delta])).toEqual([
        ['reasoning', 'plan '],
        ['text', 'Hi'],
      ]);
      expect(contentDeltas(seen).every((delta) => delta.attempt === 1 && delta.segment === 1)).toBe(
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  test('reconciles harness structured repair output with the final segment', async () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const seen: TaskContentEvent[] = [];
    const port = new FakePort();
    port.onSpawn = (record) => {
      const isRepair = record.args.includes('--tools');
      queueMicrotask(() => {
        if (isRepair) {
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '{"answer":' },
            },
          });
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '"fixed"}' },
            },
          });
          emitLine(record.child, { type: 'result', result: '{"answer":"fixed"}' });
        } else {
          emitLine(record.child, {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '{"answer":1}' },
            },
          });
          emitLine(record.child, { type: 'result', result: '{"answer":1}' });
        }
        record.child.exit(0, null);
      });
    };
    const env = await setupHarnessEnvironment(port, {
      capabilities: { ...HARNESS_CAPS, streaming: true },
      extraGateway: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ responseSchema: schema }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.structured).toEqual({ answer: 'fixed' });
      expect(record.result?.text).toBe('{"answer":"fixed"}');
      expect(contentSegments(seen).map((segment) => segment.segment)).toEqual([1, 2]);
      const finalSegmentText = contentDeltas(seen)
        .filter((delta) => delta.segment === 2 && delta.kind === 'text')
        .map((delta) => delta.delta)
        .join('');
      expect(finalSegmentText).toBe('{"answer":"fixed"}');
      expect(record.result?.text).toBe(finalSegmentText);
    } finally {
      await env.cleanup();
    }
  });

  test('does not forward harness deltas when the provider reports no streaming', async () => {
    const seen: TaskContentEvent[] = [];
    const port = new FakePort();
    port.onSpawn = (record) => {
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } },
        });
        emitLine(record.child, { type: 'result', result: 'final-only' });
        record.child.exit(0, null);
      });
    };
    const env = await setupHarnessEnvironment(port, {
      extraGateway: { onTaskContent: (event) => seen.push(event) },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('final-only');
      expect(contentDeltas(seen)).toEqual([]);
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway task content reconciliation and privacy', () => {
  test('reconciles a streaming success to final segment text and keeps reasoning out of records', async () => {
    let onEvent: GenerateOptions['onEvent'];
    const gate = new Deferred<ProviderResponse>();
    const provider = makeClient(async (_request, _attempt, options) => {
      onEvent = options?.onEvent;
      return gate.promise;
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true, reasoningStream: true },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => onEvent !== undefined, 'provider stream observer');
      const frames: TaskContentDelta[] = [];
      let ended = 0;
      env.gateway.taskContent.subscribe(
        { taskId: submitted.taskId },
        (frame) => frames.push(frame.event),
        () => {
          ended += 1;
        },
      );
      expect(env.gateway.taskContent.hasActiveEntry(submitted.taskId)).toBe(true);

      onEvent?.({ type: 'output_delta', text: 'live ' });
      onEvent?.({ type: 'reasoning_delta', text: 'hidden-reasoning' });
      onEvent?.({ type: 'output_delta', text: 'text' });
      expect(env.scheduler.runMin()).toBe(60);
      expect(frames.map((delta) => [delta.kind, delta.delta, delta.seq])).toEqual([
        ['text', 'live ', 1],
        ['reasoning', 'hidden-reasoning', 2],
        ['text', 'text', 3],
      ]);

      gate.resolve(response('different-provider-text'));
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('live text');
      expect(record.result?.text).not.toContain('hidden-reasoning');
      expect(JSON.stringify(record)).not.toContain('hidden-reasoning');
      expect(ended).toBe(1);
      expect(env.gateway.taskContent.hasActiveEntry(submitted.taskId)).toBe(false);
      expect(env.gateway.taskContent.activeEntryCount).toBe(0);

      const events = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      const eventText = JSON.stringify(events);
      expect(eventText).not.toContain('live text');
      expect(eventText).not.toContain('hidden-reasoning');
      expect(eventText).not.toContain('different-provider-text');
      const logText = JSON.stringify(env.logs);
      expect(logText).not.toContain('live text');
      expect(logText).not.toContain('hidden-reasoning');
      expect(logText).not.toContain('different-provider-text');

      const lateFrames = frames.length;
      env.gateway.taskContent.apply({
        type: 'delta',
        taskId: submitted.taskId,
        attempt: 1,
        segment: 1,
        kind: 'text',
        delta: 'late',
      });
      expect(frames).toHaveLength(lateFrames);
      const snapshot = await env.gateway.taskContent.read({ taskId: submitted.taskId });
      expect(snapshot).toMatchObject({
        mode: 'snapshot',
        snapshot: { status: 'succeeded', text: '', seq: 0 },
      });
    } finally {
      await env.cleanup();
    }
  });

  test('redacts secrets split across leading and trailing flush boundaries in live content and result', async () => {
    const secret = 'supersecret-token';
    const first = secret.slice(0, 5);
    const rest = secret.slice(5);
    let onEvent: GenerateOptions['onEvent'];
    const gate = new Deferred<ProviderResponse>();
    const provider = makeClient(async (_request, _attempt, options) => {
      onEvent = options?.onEvent;
      return gate.promise;
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true, reasoningStream: true },
      gatewayExtras: { redactionSecrets: [secret] },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => onEvent !== undefined, 'provider stream observer');
      const frames: TaskContentDelta[] = [];
      env.gateway.taskContent.subscribe({ taskId: submitted.taskId }, (frame) =>
        frames.push(frame.event),
      );

      onEvent?.({ type: 'output_delta', text: `lead ${first}` });
      expect(frames.map((frame) => [frame.kind, frame.delta])).toEqual([['text', 'lead ']]);
      const leadingSnapshot = env.gateway.taskContent.snapshot(submitted.taskId);
      expect(leadingSnapshot?.text).toBe('lead ');
      expect(JSON.stringify(leadingSnapshot)).not.toContain(first);

      onEvent?.({ type: 'output_delta', text: `${rest} tail` });
      expect(env.scheduler.runMin()).toBe(60);
      expect(frames.map((frame) => [frame.kind, frame.delta])).toEqual([
        ['text', 'lead '],
        ['text', '[redacted] tail'],
      ]);

      onEvent?.({ type: 'reasoning_delta', text: `think ${first}` });
      expect(env.scheduler.runMin()).toBe(60);
      env.clock.now += 60;
      onEvent?.({ type: 'reasoning_delta', text: `${rest}!` });
      const snapshot = env.gateway.taskContent.snapshot(submitted.taskId);
      expect(snapshot).toMatchObject({
        text: 'lead [redacted] tail',
        reasoning: 'think [redacted]!',
      });
      for (const output of [JSON.stringify(frames), JSON.stringify(snapshot)]) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(first);
        expect(output).not.toContain(rest);
      }

      gate.resolve(response('provider-final'));
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('lead [redacted] tail');
      expect(record.result?.text).not.toContain('think');
      const persisted = JSON.stringify(record);
      const logs = JSON.stringify(env.logs);
      const events = JSON.stringify(env.gateway.taskEvents(submitted.taskId, 'caller').events);
      for (const output of [persisted, logs, events]) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(first);
        expect(output).not.toContain(rest);
      }
    } finally {
      await env.cleanup();
    }
  });

  test('redacts secret-store values split across flush boundaries in live content', async () => {
    const secret = 'store-supersecret';
    const first = secret.slice(0, 5);
    const rest = secret.slice(5);
    const secretDir = await mkdtemp(join(tmpdir(), 'ophinion-content-secrets-'));
    const store = new SecretStore({ dataDir: secretDir });
    await store.set('token', secret);
    let onEvent: GenerateOptions['onEvent'];
    const gate = new Deferred<ProviderResponse>();
    const provider = makeClient(async (_request, _attempt, options) => {
      onEvent = options?.onEvent;
      return gate.promise;
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true },
      gatewayExtras: { secrets: store },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => onEvent !== undefined, 'provider stream observer');
      const frames: TaskContentDelta[] = [];
      env.gateway.taskContent.subscribe({ taskId: submitted.taskId }, (frame) =>
        frames.push(frame.event),
      );
      onEvent?.({ type: 'output_delta', text: `pre ${first}` });
      env.clock.now += 60;
      onEvent?.({ type: 'output_delta', text: `${rest} end` });
      expect(frames.map((frame) => frame.delta)).toEqual(['pre ', '[REDACTED] end']);
      gate.resolve(response('ignored-provider-text'));
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('pre [REDACTED] end');
      for (const output of [
        JSON.stringify(frames),
        JSON.stringify(record),
        JSON.stringify(env.logs),
      ]) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(first);
        expect(output).not.toContain(rest);
      }
    } finally {
      await env.cleanup();
      await rm(secretDir, { recursive: true, force: true });
    }
  });

  test('reconciles truncated streaming content with the snapshot prefix and protocol limit', async () => {
    let onEvent: GenerateOptions['onEvent'];
    const gate = new Deferred<ProviderResponse>();
    const provider = makeClient(async (_request, _attempt, options) => {
      onEvent = options?.onEvent;
      return gate.promise;
    });
    const env = await setupEnvironment({
      client: provider.client,
      capabilities: { ...CAPS, streaming: true },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => onEvent !== undefined, 'provider stream observer');
      const frames: TaskContentDelta[] = [];
      env.gateway.taskContent.subscribe({ taskId: submitted.taskId }, (frame) =>
        frames.push(frame.event),
      );
      const first = 'a'.repeat(600_000);
      const second = 'b'.repeat(600_000);
      onEvent?.({ type: 'output_delta', text: first });
      onEvent?.({ type: 'output_delta', text: second });
      const snapshot = env.gateway.taskContent.snapshot(submitted.taskId);
      expect(snapshot).toMatchObject({ truncated: true });
      expect(snapshot?.text).toHaveLength(1_000_000);
      expect(snapshot?.text).toBe(`${first}${'b'.repeat(400_000)}`);
      expect(frames.every((frame) => frame.delta.length <= 1_000_000)).toBe(true);

      gate.resolve(response('ignored-provider-text'));
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe(snapshot?.text);
    } finally {
      await env.cleanup();
    }
  });

  test('releases content state and observers on cancellation and shutdown', async () => {
    const gates: Deferred<ProviderResponse>[] = [];
    const env = await setupEnvironment({
      client: {
        generate(_request, options) {
          const gate = new Deferred<ProviderResponse>();
          gates.push(gate);
          options?.signal?.addEventListener(
            'abort',
            () => gate.reject(providerError('llm_cancelled', 'aborted', { retryable: false })),
            { once: true },
          );
          return gate.promise;
        },
      },
      capabilities: { ...CAPS, streaming: true },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 1, 'provider call');
      let ended = 0;
      const frames: TaskContentDelta[] = [];
      env.gateway.taskContent.subscribe(
        { taskId: submitted.taskId },
        (frame) => frames.push(frame.event),
        () => {
          ended += 1;
        },
      );
      env.gateway.taskContent.apply({
        type: 'segment_start',
        taskId: submitted.taskId,
        attempt: 1,
        segment: 1,
      });
      env.gateway.taskContent.apply({
        type: 'delta',
        taskId: submitted.taskId,
        attempt: 1,
        segment: 1,
        kind: 'text',
        delta: 'partial',
      });
      expect(frames).toHaveLength(1);
      await env.gateway.cancelTask('caller', submitted.taskId);
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'cancelled',
        'task cancellation',
      );
      expect(ended).toBe(1);
      expect(env.gateway.taskContent.hasActiveEntry(submitted.taskId)).toBe(false);
      env.gateway.taskContent.apply({
        type: 'delta',
        taskId: submitted.taskId,
        attempt: 1,
        segment: 1,
        kind: 'text',
        delta: 'after-cancel',
      });
      expect(frames).toHaveLength(1);

      const second = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 2, 'second provider call');
      let shutdownEnded = 0;
      env.gateway.taskContent.subscribe(
        { taskId: second.taskId },
        () => undefined,
        () => {
          shutdownEnded += 1;
        },
      );
      await env.gateway.shutdown();
      expect(shutdownEnded).toBe(1);
      expect(env.gateway.taskContent.activeEntryCount).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps non-streaming tasks final-only with an empty live snapshot', async () => {
    const provider = makeClient(async () => response('plain'));
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('plain');
      const snapshot = await env.gateway.taskContent.read({ taskId: submitted.taskId });
      expect(snapshot).toMatchObject({
        mode: 'snapshot',
        snapshot: { status: 'succeeded', text: '', reasoning: '', seq: 0 },
      });
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway storage recovery', () => {
  test('automatically probes recovery with bounded backoff and cancels on shutdown', async () => {
    const provider = makeClient(async () => response('recovered'));
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: {
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 25, multiplier: 2 },
      },
    });
    try {
      const originalSave = env.taskStore.save.bind(env.taskStore);
      const originalLoad = env.taskStore.load.bind(env.taskStore);
      let failStorage = true;
      env.taskStore.save = async (record) => {
        if (failStorage && record.status === 'running') throw new Error('disk full');
        await originalSave(record);
      };
      env.taskStore.load = async () => {
        if (failStorage) throw new Error('storage offline');
        await originalLoad();
      };
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.scheduler.delays()).toContain(10);
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.scheduler.delays().includes(20));
      expect(env.scheduler.runMin()).toBe(20);
      await waitFor(() => env.scheduler.delays().includes(25));
      expect(env.scheduler.runMin()).toBe(25);
      await waitFor(() => env.scheduler.delays().includes(25));

      failStorage = false;
      expect(env.scheduler.runMin()).toBe(25);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(provider.requests).toHaveLength(1);

      env.taskStore.save = async (record) => {
        if (record.status === 'running') throw new Error('disk full');
        await originalSave(record);
      };
      env.taskStore.load = async () => {
        throw new Error('storage offline');
      };
      await env.gateway.submitTask('caller', submitRequest({ idempotencyKey: 'shutdown-key' }));
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.scheduler.delays()).toContain(10);
      await env.gateway.shutdown();
      expect(env.scheduler.delays()).not.toContain(10);
      expect(env.gateway.getRecoveryStatus().state).toBe('degraded');
    } finally {
      await env.cleanup();
    }
  });

  test('schedules recovery when usage-key retirement degrades the ledger on eviction', async () => {
    let failRetire = true;
    const fs: TaskStoreFs = {
      ...nodeTaskStoreFs,
      async open(path, flags) {
        const handle = await nodeTaskStoreFs.open(path, flags);
        if (flags !== 'a' || !path.endsWith('usage.log')) return handle;
        return {
          writeFile(data, encoding) {
            if (failRetire && data.includes('"kind":"retire"')) {
              return Promise.reject(new Error('disk full retire'));
            }
            return handle.writeFile(data, encoding);
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    };
    const provider = makeClient(async () => response('retired-ok'));
    const env = await setupEnvironment({
      client: provider.client,
      taskStoreFs: fs,
      retention: { maxCompleted: 0, ttlMs: 60_000 },
      gatewayExtras: { storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 } },
    });
    try {
      await env.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () =>
          env.gateway.getRecoveryStatus().state === 'degraded' &&
          env.scheduler.delays().includes(10),
        'usage-key retirement recovery probe',
      );
      expect(env.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        operation: 'usage-ledger',
      });
      failRetire = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready', 'recovery');
      await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => provider.requests.length === 2, 'second provider call');
      await waitFor(
        () => env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd > 0.0015,
        'second usage settlement',
      );
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.002, 9);
    } finally {
      await env.cleanup();
    }
  });

  test('completed result survives storage failure during the result update', async () => {
    const provider = makeClient(async () => response('completed-result'));
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: {
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let failResultSave = true;
      env.taskStore.save = async (record) => {
        if (failResultSave && record.status === 'running' && record.result !== null) {
          throw new Error('disk full');
        }
        await originalSave(record);
      };
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => provider.requests.length === 1);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('running');
      expect(env.gateway.getRecoveryStatus().pendingTransitions).toBeGreaterThanOrEqual(1);

      failResultSave = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('completed-result');
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('workspace metadata write failure pauses before provider launch and resumes', async () => {
    const provider = makeClient(async () => response('workspace-ok'));
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: {
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let failWorkspaceSave = true;
      env.taskStore.save = async (record) => {
        if (
          failWorkspaceSave &&
          record.status === 'running' &&
          record.workspaceId !== null &&
          record.result === null &&
          record.toolCalls.total === 0
        ) {
          throw new Error('disk full');
        }
        await originalSave(record);
      };
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'workspace-key',
          workspace: { kind: 'shared', id: 'ws-recovery' },
        }),
      );
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(provider.requests).toHaveLength(0);
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('running');
      expect(env.taskStore.get(submitted.taskId)?.workspaceId).toBeNull();

      failWorkspaceSave = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(provider.requests).toHaveLength(1);
      expect(record.workspaceId).toBe('shared/caller/ws-recovery');
      expect(record.result?.text).toBe('workspace-ok');
    } finally {
      await env.cleanup();
    }
  });

  test('retains and replays failed permission put persistence before awaiting visibility', async () => {
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('permission-allowed');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'permission' } }],
      });
    });
    const env = await setupEnvironment({
      client: provider.client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {},
      },
      gatewayExtras: {
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const originalPut = env.taskStore.putPermission.bind(env.taskStore);
      let failPut = true;
      env.taskStore.putPermission = async (request) => {
        if (failPut) throw new Error('disk full');
        await originalPut(request);
      };
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.gateway.getRecoveryStatus().pendingPermissionWrites).toBe(1);
      expect(env.taskStore.listPendingPermissions()).toEqual([]);
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('running');
      expect(env.permissions.listPending()).toHaveLength(1);

      failPut = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      const pending = env.permissions.listPending()[0];
      expect(pending).toBeDefined();
      expect(env.taskStore.listPendingPermissions().map((request) => request.id)).toEqual([
        pending?.id,
      ]);
      await env.gateway.respondToPermission('caller', {
        requestId: pending!.id,
        decision: 'allow',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    } finally {
      await env.cleanup();
    }
  });

  test('retains failed permission resolution and repairs projection after recovery', async () => {
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('resolution-recovered');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'permission' } }],
      });
    });
    const sequencer = new SyncSequencer();
    const projections = createLlmSyncProjections({ sequencer });
    const env = await setupEnvironment({
      client: provider.client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {},
      },
      gatewayExtras: {
        projections,
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      const pending = env.permissions.listPending()[0]!;
      expect(projections.permissions.getItem(pending.id)).toBeDefined();
      const originalResolve = env.taskStore.resolvePermission.bind(env.taskStore);
      let failResolve = true;
      env.taskStore.resolvePermission = async (resolution) => {
        if (failResolve) throw new Error('disk full');
        return originalResolve(resolution);
      };

      await env.gateway.respondToPermission('caller', {
        requestId: pending.id,
        decision: 'allow',
      });
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.gateway.getRecoveryStatus().pendingPermissionWrites).toBe(1);
      expect(projections.permissions.getItem(pending.id)).toBeDefined();

      failResolve = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      await waitFor(() => {
        const status = env.taskStore.get(submitted.taskId)?.status;
        return status === 'succeeded' || status === 'failed' || status === 'cancelled';
      });
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error).toBeNull();
      expect(record).toMatchObject({
        status: 'succeeded',
        result: { text: 'resolution-recovered' },
      });
      expect(projections.permissions.getItem(pending.id)).toBeUndefined();
    } finally {
      await projections.closeAndDrain().catch(() => undefined);
      await env.cleanup();
    }
  });

  test('restores route-scoped grants and preapprovals for recovered tasks after routing changes', async () => {
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('route-done');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'route' } }],
      });
    });
    const gradingPolicy = toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] });
    const env = await setupEnvironment({
      client: provider.client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {
          grading: { configId: 'p1', model: 'model-a', toolPolicy: gradingPolicy },
        },
      },
      grantsSetup: (grants) => {
        grants.setRouteGrants('default', { coreTools: true });
        grants.setRouteGrants('grading', { coreTools: true });
      },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'route-initial',
          purpose: 'grading',
          tools: { coreTools: ['echo'] },
          toolPolicy: gradingPolicy,
        }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      const pending = env.permissions.listPending()[0]!;
      await env.gateway.respondToPermission('caller', {
        requestId: pending.id,
        decision: 'allow',
        scope: 'route',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const completed = env.taskStore.get(submitted.taskId)!;
      expect(completed.routeSnapshot.routeKey).toBe('grading');

      env.routing.purposes = {};
      const recovered: TaskRecord = {
        ...completed,
        id: 'recovered-route',
        idempotencyKey: 'route-recovered',
        payloadHash: 'route-recovered-hash',
        status: 'queued',
        attempts: 0,
        createdAt: iso(BASE_TIME + 1000),
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
        usage: null,
        toolCalls: { total: 0, events: [] },
        permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
        workspaceId: null,
        nextAttemptAt: null,
      };
      await env.taskStore.save(recovered);
      const summary = await env.gateway.recover();
      expect(summary.queued).toBe(1);
      await waitFor(() => env.taskStore.get('recovered-route')?.status === 'succeeded');
      expect(env.permissions.listPending()).toEqual([]);
      const record = await env.gateway.getTask('caller', 'recovered-route');
      expect(record.routeSnapshot.routeKey).toBe('grading');
      expect(record.result?.text).toBe('route-done');
    } finally {
      await env.cleanup();
    }
  });

  test('queue-full rejection happens before persistence and never executes after hard restart', async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-restart-'));
    const hold = new Deferred<ProviderResponse>();
    const provider = makeClient(async (request) => {
      const content = request.messages[0]?.content ?? '';
      if (content === 'accepted-hold') return hold.promise;
      return response(`done:${content}`);
    });
    const env = await setupEnvironment({
      client: provider.client,
      dataDir: sharedDir,
      removeDirOnCleanup: false,
      gatewayExtras: { queueCapacity: 1, queueConcurrency: 1 },
    });
    let restarted: TestEnvironment | undefined;
    try {
      await env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'accepted-queue-hold',
          messages: [{ role: 'user', content: 'accepted-hold' }],
        }),
      );
      await waitFor(() => provider.requests.length === 1);
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let rejectedSaves = 0;
      env.taskStore.save = async (record) => {
        if (record.idempotencyKey === 'rejected-queue-full') rejectedSaves += 1;
        await originalSave(record);
      };
      await expect(
        env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: 'rejected-queue-full',
            messages: [{ role: 'user', content: 'rejected-work' }],
          }),
        ),
      ).rejects.toMatchObject({ code: 'queue_full' });
      expect(rejectedSaves).toBe(0);
      expect(
        env.taskStore.list().some((record) => record.idempotencyKey === 'rejected-queue-full'),
      ).toBe(false);
      await env.cleanup();

      const restartProvider = makeClient(async (request) =>
        response(`restart:${request.messages[0]?.content ?? ''}`),
      );
      restarted = await setupEnvironment({
        client: restartProvider.client,
        dataDir: sharedDir,
        gatewayExtras: { queueCapacity: 4, queueConcurrency: 2 },
      });
      await restarted.gateway.recover();
      await waitFor(() => restarted !== undefined && restarted.gateway.queue.stats.queued === 0);
      expect(
        restartProvider.requests.some(
          (request) => request.messages[0]?.content === 'rejected-work',
        ),
      ).toBe(false);
      expect(
        restarted.taskStore
          .list()
          .some((record) => record.idempotencyKey === 'rejected-queue-full'),
      ).toBe(false);
    } finally {
      await restarted?.cleanup();
      await rm(sharedDir, { recursive: true, force: true });
    }
  });

  test('blocked durable submit accepted across shutdown and reopen', async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-blocked-submit-'));
    const env = await setupEnvironment({
      client: makeClient(async () => response('never-in-first-process')).client,
      dataDir: sharedDir,
      removeDirOnCleanup: false,
      gatewayExtras: { queueCapacity: 4, queueConcurrency: 1 },
    });
    let restarted: TestEnvironment | undefined;
    try {
      const releaseSave = new Deferred<void>();
      const originalSave = env.taskStore.save.bind(env.taskStore);
      let saveBlocked = false;
      env.taskStore.save = async (record) => {
        if (record.idempotencyKey === 'blocked-durable-submit' && record.status === 'queued') {
          saveBlocked = true;
          await releaseSave.promise;
        }
        await originalSave(record);
      };
      const submitPromise = env.gateway.submitTask(
        'caller',
        submitRequest({
          idempotencyKey: 'blocked-durable-submit',
          messages: [{ role: 'user', content: 'blocked-durable-submit' }],
        }),
      );
      await waitFor(() => saveBlocked);
      await env.gateway.shutdown();
      releaseSave.resolve();
      const accepted = await submitPromise;
      expect(accepted).toMatchObject({ status: 'queued', deduplicated: false });
      expect(env.taskStore.get(accepted.taskId)?.status).toBe('queued');

      const restartProvider = makeClient(async (request) =>
        response(`restarted:${request.messages[0]?.content ?? ''}`),
      );
      restarted = await setupEnvironment({
        client: restartProvider.client,
        dataDir: sharedDir,
        gatewayExtras: { queueCapacity: 4, queueConcurrency: 1 },
      });
      await restarted.gateway.recover();
      await waitFor(() =>
        restartProvider.requests.some(
          (request) => request.messages[0]?.content === 'blocked-durable-submit',
        ),
      );
      await waitFor(() => restarted?.taskStore.get(accepted.taskId)?.status === 'succeeded');
      const record = await restarted.gateway.getTask('caller', accepted.taskId);
      expect(record.status).toBe('succeeded');
      expect(record.result?.text).toBe('restarted:blocked-durable-submit');
    } finally {
      await restarted?.cleanup();
      await rm(sharedDir, { recursive: true, force: true });
    }
  });

  test('holds queue launches until pending permission writes are reconciled', async () => {
    const provider = makeClient(async (request) => {
      const content = request.messages[0]?.content ?? '';
      if (content === 'queued-recovery') return response('queued-done');
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('permission-done');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'hold' } }],
      });
    });
    const env = await setupEnvironment({
      client: provider.client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {},
      },
      gatewayExtras: {
        queueConcurrency: 2,
        queueCapacity: 8,
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const originalPut = env.taskStore.putPermission.bind(env.taskStore);
      let failPut = true;
      let putAttempts = 0;
      env.taskStore.putPermission = async (request) => {
        putAttempts += 1;
        if (failPut) throw new Error('disk full');
        return originalPut(request);
      };
      const first = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      const base = env.taskStore.get(first.taskId);
      expect(base).toBeDefined();
      const queuedRecord: TaskRecord = {
        ...base!,
        id: 'queued-recovery-task',
        idempotencyKey: 'queued-recovery-key',
        payloadHash: 'queued-recovery-hash',
        request: {
          ...base!.request,
          messages: [{ role: 'user', content: 'queued-recovery' }],
        },
        status: 'queued',
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
        usage: null,
        toolCalls: { total: 0, events: [] },
        permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
        workspaceId: null,
        nextAttemptAt: null,
      };
      await env.taskStore.save(queuedRecord);
      const attemptsBefore = putAttempts;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => putAttempts > attemptsBefore);
      expect(env.gateway.getRecoveryStatus().state).toBe('degraded');
      expect(
        provider.requests.some((request) => request.messages[0]?.content === 'queued-recovery'),
      ).toBe(false);

      failPut = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      await waitFor(() =>
        provider.requests.some((request) => request.messages[0]?.content === 'queued-recovery'),
      );
      await waitFor(() => env.taskStore.get('queued-recovery-task')?.status === 'succeeded');
      expect(env.taskStore.get('queued-recovery-task')?.status).toBe('succeeded');
    } finally {
      await env.cleanup();
    }
  });

  test('replayed permission response waits for durable awaiting state and ends running/succeeded', async () => {
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('replayed-resolution');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'core_echo', arguments: { text: 'race' } }],
      });
    });
    const gatewayRef: { gateway?: LlmGateway } = {};
    let responsePromise: Promise<unknown> | undefined;
    const env = await setupEnvironment({
      client: provider.client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {},
      },
      gatewayExtras: {
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
        onPermissionRequest: (request) => {
          responsePromise = gatewayRef.gateway?.respondToPermission('caller', {
            requestId: request.id,
            decision: 'allow',
          });
        },
      },
    });
    gatewayRef.gateway = env.gateway;
    try {
      const originalPut = env.taskStore.putPermission.bind(env.taskStore);
      let failPut = true;
      env.taskStore.putPermission = async (request) => {
        if (failPut) throw new Error('disk full');
        return originalPut(request);
      };
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'degraded');
      expect(env.gateway.getRecoveryStatus().pendingPermissionWrites).toBe(1);
      failPut = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => responsePromise !== undefined);
      await responsePromise;
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.status).toBe('succeeded');
      expect(record.result?.text).toBe('replayed-resolution');
      expect(env.gateway.getRecoveryStatus().state).toBe('ready');
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway shutdown and isolation', () => {
  test('shutdown aborts active runs, releases permission waits, flushes store and rejects new work', async () => {
    const pending = new Deferred<ProviderResponse>();
    let providerSignal: AbortSignal | undefined;
    const client = makeClient(() => pending.promise).client;
    const originalGenerate = client.generate.bind(client);
    client.generate = (request, options) => {
      providerSignal = options?.signal;
      return originalGenerate(request, options);
    };
    const env = await setupEnvironment({ client });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'running');
      expect(providerSignal?.aborted).toBe(false);
      let flushed = false;
      const originalFlush = env.taskStore.flush.bind(env.taskStore);
      env.taskStore.flush = async () => {
        flushed = true;
        await originalFlush();
      };
      await env.gateway.shutdown();
      expect(providerSignal?.aborted).toBe(true);
      expect(flushed).toBe(true);
      const record = env.taskStore.get(submitted.taskId);
      expect(record?.status).toBe('cancelled');
      await expect(env.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_cancelled',
      });
      await env.gateway.shutdown();
    } finally {
      await env.cleanup();
    }
  });

  test('fails launch and completion saves without phantom states and exposes recovery projection', async () => {
    const launchProvider = makeClient(async () => response('launched'));
    const sequencer = new SyncSequencer();
    const projections = createLlmSyncProjections({ sequencer });
    const launchEnv = await setupEnvironment({
      client: launchProvider.client,
      gatewayExtras: { projections },
    });
    try {
      const originalSave = launchEnv.taskStore.save.bind(launchEnv.taskStore);
      let failLaunch = true;
      launchEnv.taskStore.save = async (record) => {
        if (failLaunch && record.status === 'running') throw new Error('disk full');
        await originalSave(record);
      };
      const submitted = await launchEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => launchEnv.gateway.getRecoveryStatus().state === 'degraded');
      expect(launchProvider.requests).toHaveLength(0);
      expect(launchEnv.taskStore.get(submitted.taskId)?.status).toBe('queued');
      expect((await launchEnv.gateway.getTask('caller', submitted.taskId)).status).toBe('queued');
      expect(launchEnv.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        operation: 'launch-save',
        taskId: submitted.taskId,
      });
      await waitFor(() => projections.recovery.getItem('status')?.state === 'degraded');
      await expect(launchEnv.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_unavailable',
      });

      failLaunch = false;
      expect(await launchEnv.gateway.reopenStorage()).toBe(true);
      await waitFor(() => launchEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(launchProvider.requests).toHaveLength(1);
      const completed = await launchEnv.gateway.getTask('caller', submitted.taskId);
      expect(completed.status).toBe('succeeded');
      expect(completed.result?.text).toBe('launched');
      await waitFor(() => projections.recovery.getItem('status')?.state === 'ready');
      await projections.closeAndDrain();
    } finally {
      await launchEnv.cleanup();
    }

    const completionProvider = makeClient(async () => response('completed'));
    const completionEnv = await setupEnvironment({ client: completionProvider.client });
    try {
      const originalSave = completionEnv.taskStore.save.bind(completionEnv.taskStore);
      let failCompletion = true;
      completionEnv.taskStore.save = async (record) => {
        if (failCompletion && record.status === 'succeeded') throw new Error('disk full');
        await originalSave(record);
      };
      const submitted = await completionEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => completionEnv.gateway.getRecoveryStatus().state === 'degraded');
      expect(completionProvider.requests).toHaveLength(1);
      expect(completionEnv.taskStore.get(submitted.taskId)?.status).toBe('running');
      expect((await completionEnv.gateway.getTask('caller', submitted.taskId)).status).toBe(
        'running',
      );
      expect(completionEnv.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        operation: 'outcome-save',
        taskId: submitted.taskId,
        pendingTransitions: 1,
      });

      failCompletion = false;
      expect(await completionEnv.gateway.reopenStorage()).toBe(true);
      const completed = await completionEnv.gateway.getTask('caller', submitted.taskId);
      expect(completed.status).toBe('succeeded');
      expect(completed.result?.text).toBe('completed');
      expect(completionProvider.requests).toHaveLength(1);
      expect(completionEnv.taskStore.get(submitted.taskId)?.status).toBe('succeeded');
      expect(completionEnv.gateway.getRecoveryStatus().state).toBe('ready');
    } finally {
      await completionEnv.cleanup();
    }
  });

  test('recovery requeues unfinished tasks without mutating completed ones', async () => {
    const client = makeClient(async () => response('ok')).client;
    const env = await setupEnvironment({ client });
    try {
      const done = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(done.taskId)?.status === 'succeeded');
      const completed = env.taskStore.get(done.taskId)!;
      const queued: TaskRecord = {
        ...completed,
        id: 'task-recovered',
        idempotencyKey: 'recovered-key',
        status: 'queued',
        attempts: 0,
        result: null,
        error: null,
        startedAt: null,
        finishedAt: null,
      };
      await env.taskStore.save(queued);
      const summary = await env.gateway.recover();
      expect(summary.queued).toBe(1);
      await waitFor(() => env.taskStore.get('task-recovered')?.status === 'succeeded');
      const completedAfter = env.taskStore.get(done.taskId)!;
      expect(completedAfter.result).toEqual(completed.result);
      expect(completedAfter.status).toBe('succeeded');
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway recovery integration', () => {
  test('recovers a full queue with active work after launch and completion save failures', async () => {
    const gates = new Map<string, Deferred<ProviderResponse>>();
    const provider = makeClient(async (request) => {
      const content = request.messages[0]?.content ?? '';
      const gate = new Deferred<ProviderResponse>();
      gates.set(content, gate);
      return gate.promise;
    });
    const env = await setupEnvironment({
      client: provider.client,
      gatewayExtras: {
        queueConcurrency: 2,
        queueCapacity: 3,
        storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
      },
    });
    try {
      const contents = (): (string | undefined)[] =>
        provider.requests.map((request) => request.messages[0]?.content);
      const submit = (content: string) =>
        env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: `key-${content}`,
            messages: [{ role: 'user', content }],
          }),
        );
      const first = await submit('a');
      const second = await submit('b');
      const third = await submit('c');
      await waitFor(() => gates.size === 2, 'first two provider launches');
      expect([...gates.keys()]).toEqual(['a', 'b']);
      expect(env.gateway.queue.stats).toMatchObject({ active: 2, queued: 1, retryTimers: 0 });
      const persistedKeys = env.taskStore.list().map((record) => record.idempotencyKey);
      await expect(submit('rejected')).rejects.toMatchObject({ code: 'queue_full' });
      expect(env.taskStore.list().map((record) => record.idempotencyKey)).toEqual(persistedKeys);
      expect(contents()).toEqual(['a', 'b']);

      const originalSave = env.taskStore.save.bind(env.taskStore);
      let failCompletion = true;
      env.taskStore.save = async (record) => {
        if (failCompletion && record.id === first.taskId && record.status === 'succeeded') {
          throw new Error('disk full');
        }
        await originalSave(record);
      };
      gates.get('a')?.resolve(response('a-done'));
      await waitFor(
        () =>
          env.gateway.getRecoveryStatus().state === 'degraded' &&
          env.gateway.getRecoveryStatus().operation === 'outcome-save' &&
          env.gateway.getRecoveryStatus().taskId === first.taskId,
        'completion save failure',
      );
      expect(env.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        operation: 'outcome-save',
        taskId: first.taskId,
        pendingTransitions: 1,
      });
      expect((await env.gateway.getTask('caller', first.taskId)).status).toBe('running');
      expect(env.taskStore.get(first.taskId)?.status).toBe('running');
      expect((await env.gateway.getTask('caller', second.taskId)).status).toBe('running');
      expect((await env.gateway.getTask('caller', third.taskId)).status).toBe('queued');
      expect(gates.has('c')).toBe(false);
      expect(contents()).toEqual(['a', 'b']);

      failCompletion = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(
        () => env.taskStore.get(first.taskId)?.status === 'succeeded',
        'first completion recovery',
      );
      await waitFor(() => gates.has('c'), 'third provider launch');
      expect((await env.gateway.getTask('caller', first.taskId)).result?.text).toBe('a-done');
      expect((await env.gateway.getTask('caller', third.taskId)).status).toBe('running');
      expect(contents()).toEqual(['a', 'b', 'c']);

      const fourth = await submit('d');
      expect(env.gateway.queue.stats).toMatchObject({ active: 2, queued: 1 });
      let failLaunch = true;
      env.taskStore.save = async (record) => {
        if (failLaunch && record.id === fourth.taskId && record.status === 'running') {
          throw new Error('disk full');
        }
        await originalSave(record);
      };
      gates.get('c')?.resolve(response('c-done'));
      await waitFor(
        () =>
          env.gateway.getRecoveryStatus().state === 'degraded' &&
          env.gateway.getRecoveryStatus().operation === 'launch-save' &&
          env.gateway.getRecoveryStatus().taskId === fourth.taskId,
        'launch save failure',
      );
      expect((await env.gateway.getTask('caller', third.taskId)).status).toBe('succeeded');
      expect((await env.gateway.getTask('caller', second.taskId)).status).toBe('running');
      expect(await env.gateway.getTask('caller', fourth.taskId)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });
      expect(env.taskStore.get(fourth.taskId)).toMatchObject({ status: 'queued', attempts: 0 });
      expect(gates.has('d')).toBe(false);
      expect(contents()).toEqual(['a', 'b', 'c']);

      failLaunch = false;
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => gates.has('d'), 'fourth provider launch');
      await waitFor(
        () => env.taskStore.get(fourth.taskId)?.status === 'running',
        'fourth running state',
      );
      expect((await env.gateway.getTask('caller', fourth.taskId)).attempts).toBe(1);
      expect(contents()).toEqual(['a', 'b', 'c', 'd']);

      gates.get('b')?.resolve(response('b-done'));
      gates.get('d')?.resolve(response('d-done'));
      await waitFor(
        () =>
          env.gateway.queue.getTask(second.taskId)?.status === 'succeeded' &&
          env.gateway.queue.getTask(fourth.taskId)?.status === 'succeeded' &&
          env.gateway.queue.stats.pendingTransitions === 0,
        'final completions',
      );
      expect(env.gateway.getRecoveryStatus().state).toBe('ready');
      expect(env.gateway.queue.stats).toMatchObject({
        queued: 0,
        active: 0,
        retryTimers: 0,
        delayed: 0,
        pendingTransitions: 0,
      });
      expect(contents()).toEqual(['a', 'b', 'c', 'd']);
      for (const task of [first, second, third, fourth]) {
        expect((await env.gateway.getTask('caller', task.taskId)).attempts).toBe(1);
      }
    } finally {
      await env.cleanup();
    }
  });

  test('restarts during provider retry backoff without early or duplicate calls', async () => {
    const sharedDir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-retry-restart-'));
    const retry = { maxAttempts: 3, initialBackoffMs: 1000, multiplier: 2, jitterRatio: 0 };
    let firstEnv: TestEnvironment | undefined;
    let restartedEnv: TestEnvironment | undefined;
    try {
      const firstProvider = makeClient(async () => {
        throw providerError('llm_rate_limited', 'slow down', { retryable: true });
      });
      firstEnv = await setupEnvironment({
        client: firstProvider.client,
        dataDir: sharedDir,
        removeDirOnCleanup: false,
        retry,
      });
      const submitted = await firstEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => {
        const record = firstEnv?.taskStore.get(submitted.taskId);
        return (
          record?.status === 'queued' &&
          record.attempts === 1 &&
          record.error?.code === 'llm_rate_limited' &&
          record.nextAttemptAt === iso(BASE_TIME + 1000) &&
          firstEnv?.gateway.queue.stats.retryTimers === 1 &&
          firstEnv.scheduler.delays().includes(1000) === true
        );
      }, 'first retry backoff persistence');
      expect(firstProvider.requests).toHaveLength(1);
      expect(firstEnv.gateway.queue.stats.retryTimers).toBe(1);
      expect(firstEnv.scheduler.delays()).toContain(1000);
      expect(await firstEnv.gateway.getTask('caller', submitted.taskId)).toMatchObject({
        status: 'queued',
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
        error: { code: 'llm_rate_limited' },
      });

      await firstEnv.gateway.shutdown();
      expect(firstEnv.gateway.queue.stats.retryTimers).toBe(0);
      expect(firstEnv.gateway.queue.stats.queued).toBe(0);
      expect(firstEnv.taskStore.get(submitted.taskId)).toMatchObject({
        status: 'queued',
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
      });
      await firstEnv.cleanup();
      firstEnv = undefined;

      const restartedProvider = makeClient(async () => response('after-restart-backoff'));
      restartedEnv = await setupEnvironment({
        client: restartedProvider.client,
        dataDir: sharedDir,
        removeDirOnCleanup: false,
        retry,
      });
      const summary = await restartedEnv.gateway.recover();
      expect(summary).toMatchObject({ queued: 1, retried: 0, failed: 0 });
      expect(restartedProvider.requests).toHaveLength(0);
      expect(restartedEnv.gateway.queue.stats).toMatchObject({
        queued: 1,
        active: 0,
        retryTimers: 1,
        delayed: 0,
      });
      expect(restartedEnv.scheduler.delays()).toContain(1000);
      expect(await restartedEnv.gateway.getTask('caller', submitted.taskId)).toMatchObject({
        status: 'queued',
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
        error: { code: 'llm_rate_limited' },
      });

      restartedEnv.clock.now = BASE_TIME + 999;
      expect(restartedEnv.scheduler.runMin()).toBe(1000);
      await waitFor(
        () =>
          restartedEnv?.gateway.queue.stats.retryTimers === 1 &&
          restartedEnv.scheduler.delays().includes(1),
        'early retry timer reschedule',
      );
      expect(restartedProvider.requests).toHaveLength(0);
      expect(restartedEnv.taskStore.get(submitted.taskId)).toMatchObject({
        status: 'queued',
        attempts: 1,
        nextAttemptAt: iso(BASE_TIME + 1000),
      });

      restartedEnv.clock.now = BASE_TIME + 1000;
      expect(restartedEnv.scheduler.runMin()).toBe(1);
      await waitFor(
        () =>
          restartedEnv?.taskStore.get(submitted.taskId)?.status === 'succeeded' &&
          restartedEnv.gateway.queue.getTask(submitted.taskId)?.status === 'succeeded',
        'restarted retry completion',
      );
      expect(restartedProvider.requests).toHaveLength(1);
      expect(await restartedEnv.gateway.getTask('caller', submitted.taskId)).toMatchObject({
        status: 'succeeded',
        attempts: 2,
        nextAttemptAt: null,
        error: null,
        result: { text: 'after-restart-backoff' },
      });
      expect(restartedEnv.gateway.queue.stats).toMatchObject({
        queued: 0,
        active: 0,
        retryTimers: 0,
        delayed: 0,
        pendingTransitions: 0,
      });
    } finally {
      await firstEnv?.cleanup();
      await restartedEnv?.cleanup();
      await rm(sharedDir, { recursive: true, force: true });
    }
  });
});

describe('LlmGateway execution characterization', () => {
  class ControlledPort extends FakePort {
    ignoreTerm = false;
    deferTermExit = false;
    override kill(pid: number, signal: NodeJS.Signals | 0): boolean {
      this.kills.push({ pid, signal });
      const child = this.spawns.find((record) => record.child.pid === Math.abs(pid))?.child;
      if (!child || child.exited) return false;
      if (signal === 'SIGTERM' && this.ignoreTerm) return true;
      if (signal === 'SIGTERM' && this.deferTermExit) {
        queueMicrotask(() => child.exit(0, 'SIGTERM'));
        return true;
      }
      child.exit(null, signal === 0 ? null : signal);
      return true;
    }
  }

  test('orders status, permission, tool and finished events and aggregates usage across turns', async () => {
    const toolGate = new Deferred<void>();
    const gatedEcho = coreTool('echo', async (input) => {
      await toolGate.promise;
      const text = input !== null && typeof input === 'object' && 'text' in input ? input.text : '';
      return { content: `echo:${String(text)}` };
    });
    const client = makeClient(async (request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_echo', arguments: { text: 'hello' } }],
          usage: usage({ inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.001 }),
        });
      }
      expect(
        request.messages.some(
          (message) => message.role === 'tool' && message.content.includes('echo:hello'),
        ),
      ).toBe(true);
      return response('final', {
        usage: usage({ inputTokens: 20, outputTokens: 7, totalTokens: 27, costUsd: 0.002 }),
      });
    }).client;
    const env = await setupEnvironment({
      client,
      tools: [gatedEcho],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            unmatched: 'ask',
            coreTools: true,
            preapproved: [],
          }),
        },
        purposes: {},
      },
    });
    try {
      let pending: PermissionRequest | null = null;
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending = event.request;
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending !== null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      await env.gateway.respondToPermission('caller', {
        requestId: (pending as unknown as PermissionRequest).id,
        decision: 'allow',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'running');
      toolGate.resolve(undefined);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('final');
      expect(record.permissionSummary).toEqual({
        requested: 1,
        allowed: 1,
        denied: 0,
        timedOut: 0,
      });
      expect(record.toolCalls.total).toBe(1);
      expect(record.usage).toMatchObject({
        inputTokens: 30,
        outputTokens: 12,
        totalTokens: 42,
        costKnown: true,
      });
      expect(record.usage?.costUsd).toBeCloseTo(0.003, 9);
      expect(record.result?.usage).toEqual(record.usage);

      const events = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(
        events.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['queued', 'running', 'awaiting_permission', 'running', 'succeeded']);
      const kinds = events.map((event) => event.kind);
      expect(
        kinds.filter((kind) => kind === 'permission_requested' || kind === 'permission_resolved'),
      ).toEqual(['permission_requested', 'permission_resolved']);
      expect(
        kinds.filter((kind) => kind === 'tool_call_started' || kind === 'tool_call_finished'),
      ).toEqual(['tool_call_started', 'tool_call_finished']);
      expect(kinds).not.toContain('error');
      expect(kinds.indexOf('permission_requested')).toBeLessThan(
        kinds.indexOf('permission_resolved'),
      );
      expect(kinds.indexOf('permission_resolved')).toBeLessThan(kinds.indexOf('tool_call_started'));
      expect(kinds.at(-2)).toBe('status');
      expect(kinds.at(-1)).toBe('finished');
      expect(events.at(-1)).toMatchObject({ kind: 'finished', status: 'succeeded' });
    } finally {
      await env.cleanup();
    }
  });

  test('reuses task-scoped permission approval across tool loop iterations', async () => {
    const toolGate = new Deferred<void>();
    const gatedEcho = coreTool('echo', async (input) => {
      await toolGate.promise;
      const text = input !== null && typeof input === 'object' && 'text' in input ? input.text : '';
      return { content: `echo:${String(text)}` };
    });
    const client = makeClient(async (_request, attempt) => {
      if (attempt <= 2) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [
            { id: `call-${attempt}`, name: 'core_echo', arguments: { text: `round-${attempt}` } },
          ],
        });
      }
      return response('scoped-done');
    }).client;
    const env = await setupEnvironment({
      client,
      tools: [gatedEcho],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            unmatched: 'ask',
            coreTools: true,
            preapproved: [],
          }),
        },
        purposes: {},
      },
    });
    try {
      let pending: PermissionRequest | null = null;
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending = event.request;
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending !== null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      await env.gateway.respondToPermission('caller', {
        requestId: (pending as unknown as PermissionRequest).id,
        decision: 'allow',
        scope: 'task',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'running');
      toolGate.resolve(undefined);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('scoped-done');
      expect(record.permissionSummary).toEqual({
        requested: 1,
        allowed: 1,
        denied: 0,
        timedOut: 0,
      });
      expect(record.toolCalls.total).toBe(2);
      expect(record.toolCalls.events.map((event) => event.status)).toEqual([
        'succeeded',
        'succeeded',
      ]);
      const events = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(
        events.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['queued', 'running', 'awaiting_permission', 'running', 'succeeded']);
      expect(events.filter((event) => event.kind === 'permission_requested')).toHaveLength(1);
      expect(events.filter((event) => event.kind === 'permission_resolved')).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('times out an in-flight provider call and ignores late settlement', async () => {
    const pending = new Deferred<ProviderResponse>();
    let providerSignal: AbortSignal | undefined;
    const client = makeClient(() => pending.promise).client;
    const originalGenerate = client.generate.bind(client);
    client.generate = (request, options) => {
      providerSignal = options?.signal;
      return originalGenerate(request, options);
    };
    const env = await setupEnvironment({ client, retry: { maxAttempts: 1, jitterRatio: 0 } });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 100 }, deadlineAt: iso(BASE_TIME + 100) }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'running');
      expect(providerSignal?.aborted).toBe(false);
      expect(env.scheduler.runMin()).toBe(100);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const failed = await env.gateway.getTask('caller', submitted.taskId);
      expect(failed.error?.code).toBe('llm_timeout');
      expect(failed.result).toBeNull();
      expect(failed.usage).toBeNull();
      expect(providerSignal?.aborted).toBe(true);
      expect(env.scheduler.size).toBe(0);
      const eventsBefore = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(
        eventsBefore.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['queued', 'running', 'failed']);
      expect(eventsBefore.at(-1)).toMatchObject({ kind: 'error', error: { code: 'llm_timeout' } });

      pending.resolve(response('late', { usage: usage({ inputTokens: 99, outputTokens: 99 }) }));
      await flushImmediate();
      await flushImmediate();
      const after = await env.gateway.getTask('caller', submitted.taskId);
      expect(after.status).toBe('failed');
      expect(after.result).toBeNull();
      expect(after.usage).toBeNull();
      expect(after.finishedAt).toBe(failed.finishedAt);
      expect(env.gateway.taskEvents(submitted.taskId, 'caller').events).toEqual(eventsBefore);
    } finally {
      await env.cleanup();
    }
  });

  test('preserves completed-turn usage when the wall-clock deadline aborts an in-flight tool', async () => {
    const toolSignal: { current: AbortSignal | null } = { current: null };
    const hangingTool = coreTool('hang', async (_input, context) => {
      toolSignal.current = context.signal;
      return new Promise(() => undefined);
    });
    const turnUsage = usage({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      costUsd: 0.004,
      costKnown: true,
    });
    const client = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-hang', name: 'core_hang', arguments: { text: 'wait' } }],
        usage: turnUsage,
      }),
    ).client;
    const env = await setupEnvironment({
      client,
      tools: [hangingTool],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: true,
            preapproved: [{ kind: 'tool', name: 'hang' }],
          }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 100 }, deadlineAt: iso(BASE_TIME + 100) }),
      );
      await waitFor(() => toolSignal.current !== null);
      expect(env.scheduler.runMin()).toBe(100);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_timeout');
      expect(record.result).toBeNull();
      expect(record.usage).toEqual(turnUsage);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(
        turnUsage.costUsd ?? 0,
        9,
      );
      expect(toolSignal.current?.aborted).toBe(true);
      expect(env.scheduler.size).toBe(0);
      const events = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(
        events.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['queued', 'running', 'failed']);
      expect(events.at(-1)).toMatchObject({
        kind: 'error',
        error: { code: 'llm_timeout' },
      });
    } finally {
      await env.cleanup();
    }
  });

  test('cancels an in-flight provider call, clears timers and reports late rejections', async () => {
    const pending = new Deferred<ProviderResponse>();
    let providerSignal: AbortSignal | undefined;
    const client = makeClient(() => pending.promise).client;
    const originalGenerate = client.generate.bind(client);
    client.generate = (request, options) => {
      providerSignal = options?.signal;
      return originalGenerate(request, options);
    };
    const env = await setupEnvironment({ client });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'running');
      expect(env.scheduler.size).toBeGreaterThan(0);
      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      expect(providerSignal?.aborted).toBe(true);
      await waitFor(() => env.scheduler.size === 0);
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.status).toBe('cancelled');
      expect(record.error?.code).toBe('llm_cancelled');
      expect(record.result).toBeNull();
      expect(record.usage).toBeNull();
      const eventsBefore = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(
        eventsBefore.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['queued', 'running', 'cancelled']);
      expect(eventsBefore.at(-2)).toMatchObject({ kind: 'status', status: 'cancelled' });
      expect(eventsBefore.at(-1)).toMatchObject({ kind: 'finished', status: 'cancelled' });
      expect(eventsBefore.some((event) => event.kind === 'error')).toBe(false);

      pending.reject(providerError('llm_unavailable', 'late failure', { retryable: true }));
      await flushImmediate();
      await flushImmediate();
      expect(env.errors.some((entry) => entry.operation === 'provider-late-error')).toBe(true);
      const after = await env.gateway.getTask('caller', submitted.taskId);
      expect(after.status).toBe('cancelled');
      expect(after.result).toBeNull();
      expect(after.usage).toBeNull();
      expect(env.gateway.taskEvents(submitted.taskId, 'caller').events).toEqual(eventsBefore);
    } finally {
      await env.cleanup();
    }
  });

  test('fails permission timeout deterministically and rejects late responses', async () => {
    const turnUsage = usage({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      costUsd: 0.0005,
      costKnown: true,
    });
    const client = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-timeout', name: 'core_echo', arguments: { text: 'wait' } }],
        usage: turnUsage,
      }),
    ).client;
    const env = await setupEnvironment({
      client,
      permissionTimeoutMs: 50,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            unmatched: 'ask',
            coreTools: true,
            preapproved: [],
          }),
        },
        purposes: {},
      },
    });
    try {
      let pending: PermissionRequest | null = null;
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending = event.request;
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending !== null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      expect(env.scheduler.runMin()).toBe(50);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_permission_timeout');
      expect(record.result).toBeNull();
      expect(record.usage).toEqual(turnUsage);
      expect(record.permissionSummary).toEqual({
        requested: 1,
        allowed: 0,
        denied: 0,
        timedOut: 1,
      });
      expect(env.permissions.pendingCount()).toBe(0);
      expect(env.scheduler.size).toBe(0);
      const eventsBefore = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      const kinds = eventsBefore.map((event) => event.kind);
      expect(kinds.indexOf('permission_requested')).toBeLessThan(
        kinds.indexOf('permission_resolved'),
      );
      expect(eventsBefore.some((event) => event.kind === 'permission_resolved')).toBe(true);
      expect(eventsBefore.filter((event) => event.kind === 'status').at(-1)).toMatchObject({
        kind: 'status',
        status: 'failed',
      });
      expect(eventsBefore.at(-1)).toMatchObject({
        kind: 'error',
        error: { code: 'llm_permission_timeout' },
      });

      await expect(
        env.gateway.respondToPermission('caller', {
          requestId: (pending as unknown as PermissionRequest).id,
          decision: 'allow',
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      const after = await env.gateway.getTask('caller', submitted.taskId);
      expect(after.status).toBe('failed');
      expect(after.error?.code).toBe('llm_permission_timeout');
      expect(env.gateway.taskEvents(submitted.taskId, 'caller').events).toEqual(eventsBefore);
    } finally {
      await env.cleanup();
    }
  });

  test('cancels a harness run, releases its workspace and ignores late output', async () => {
    const port = new FakePort();
    let child: FakeChild | null = null;
    port.onSpawn = (record) => {
      child = record.child;
    };
    const env = await setupHarnessEnvironment(port);
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      expect(env.workspaces.listHandles()).toHaveLength(1);
      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      expect(port.kills.some((kill) => kill.signal === 'SIGTERM')).toBe(true);
      const eventsBefore = env.gateway.taskEvents(submitted.taskId, 'caller').events;
      expect(eventsBefore.at(-1)).toMatchObject({ kind: 'finished', status: 'cancelled' });

      const spawned = child as unknown as FakeChild;
      emitLine(spawned, { type: 'result', result: 'late-result' });
      spawned.exit(0, null);
      await flushImmediate();
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.status).toBe('cancelled');
      expect(record.result).toBeNull();
      await waitFor(() => env.workspaces.listHandles().length === 0);
      expect(env.gateway.taskEvents(submitted.taskId, 'caller').events).toEqual(eventsBefore);
    } finally {
      await env.cleanup();
    }
  });

  test('shutdown cancels an active harness run and releases its workspace', async () => {
    const port = new FakePort();
    const env = await setupHarnessEnvironment(port);
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      expect(env.workspaces.listHandles()).toHaveLength(1);
      await env.gateway.shutdown();
      expect(port.kills.some((kill) => kill.signal === 'SIGTERM')).toBe(true);
      const record = env.taskStore.get(submitted.taskId);
      expect(record?.status).toBe('cancelled');
      expect(record?.result).toBeNull();
      expect(env.workspaces.listHandles()).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  test('retains harness SIGKILL escalation through cancel until the child exits', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    const env = await setupHarnessEnvironment(port);
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      const cancelPromise = env.gateway.cancelTask('caller', submitted.taskId);
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGTERM'), 'harness SIGTERM');
      await waitFor(() => env.scheduler.delays().includes(25), 'harness escalation timer');
      expect(env.scheduler.runMin()).toBe(25);
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGKILL'), 'harness SIGKILL');
      const cancelled = await cancelPromise;
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      await waitFor(() => env.scheduler.size === 0, 'escalation timer cleanup');
      await waitFor(() => env.workspaces.listHandles().length === 0, 'workspace release');
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(env.scheduler.runMin()).toBeNull();
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.status).toBe('cancelled');
      expect(record.result).toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  test('retains harness SIGKILL escalation through shutdown until the child exits', async () => {
    const port = new ControlledPort();
    port.ignoreTerm = true;
    const env = await setupHarnessEnvironment(port);
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      expect(env.workspaces.listHandles()).toHaveLength(1);
      const shutdownPromise = env.gateway.shutdown();
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGTERM'), 'harness SIGTERM');
      await waitFor(() => env.scheduler.delays().includes(25), 'harness escalation timer');
      expect(env.scheduler.runMin()).toBe(25);
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGKILL'), 'harness SIGKILL');
      await shutdownPromise;
      await waitFor(() => env.scheduler.size === 0, 'escalation timer cleanup');
      await waitFor(() => env.workspaces.listHandles().length === 0, 'workspace release');
      expect(port.kills.filter((kill) => kill.signal === 'SIGTERM')).toHaveLength(1);
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(1);
      expect(env.scheduler.runMin()).toBeNull();
      const record = env.taskStore.get(submitted.taskId);
      expect(record?.status).toBe('cancelled');
      expect(record?.result).toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  test('clears harness escalation when a cancelled child exits after SIGTERM', async () => {
    const port = new ControlledPort();
    const env = await setupHarnessEnvironment(port);
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      await waitFor(() => port.kills.some((kill) => kill.signal === 'SIGTERM'), 'harness SIGTERM');
      await waitFor(() => env.scheduler.size === 0, 'escalation timer cleanup');
      await waitFor(() => env.workspaces.listHandles().length === 0, 'workspace release');
      expect(port.kills.filter((kill) => kill.signal === 'SIGKILL')).toHaveLength(0);
      expect(env.scheduler.runMin()).toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  test('fails a harness permission timeout with a bounded deny response', async () => {
    const port = new FakePort();
    const responses: unknown[] = [];
    port.onSpawn = (record) => {
      record.child.stdin.onWrite = (text) => {
        if (!text.includes('control_response')) return;
        responses.push(JSON.parse(text));
        queueMicrotask(() => {
          emitLine(record.child, { type: 'result', result: 'denied-done' });
          record.child.exit(0, null);
        });
      };
      queueMicrotask(() => {
        emitLine(record.child, {
          type: 'permission_request',
          id: 'perm-timeout',
          tool_name: 'Bash',
          input: { command: 'ls' },
        });
      });
    };
    const env = await setupHarnessEnvironment(port, {
      toolPolicy: toolPolicy({
        harnessTier: 'workspace',
        coreTools: true,
        unmatched: 'ask',
        preapproved: [],
      }),
    });
    try {
      const pending: PermissionRequest[] = [];
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending.push(event.request);
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending.length > 0);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      expect(env.scheduler.runMin()).toBe(5000);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_permission_timeout');
      expect(record.result).toBeNull();
      expect(record.permissionSummary).toEqual({
        requested: 1,
        allowed: 0,
        denied: 0,
        timedOut: 1,
      });
      expect(env.permissions.pendingCount()).toBe(0);
      expect(env.scheduler.size).toBe(0);
      expect(responses[0]).toMatchObject({
        response: {
          request_id: 'perm-timeout',
          response: { behavior: 'deny' },
        },
      });
      const denyResponse = responses[0] as {
        response: { response: { message?: string } };
      };
      expect(denyResponse.response.response.message?.trim().length).toBeGreaterThan(0);
    } finally {
      await env.cleanup();
    }
  });

  test('shutdown cancels an awaiting permission wait and rejects late responses', async () => {
    const client = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-shutdown', name: 'core_echo', arguments: { text: 'wait' } }],
      }),
    ).client;
    const env = await setupEnvironment({
      client,
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            unmatched: 'ask',
            coreTools: true,
            preapproved: [],
          }),
        },
        purposes: {},
      },
    });
    try {
      let pending: PermissionRequest | null = null;
      env.permissions.subscribe((event) => {
        if (event.kind === 'request_created') pending = event.request;
      });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => pending !== null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      expect(env.scheduler.size).toBeGreaterThan(0);
      await env.gateway.shutdown();
      expect(env.scheduler.size).toBe(0);
      expect(env.permissions.pendingCount()).toBe(0);
      const record = env.taskStore.get(submitted.taskId);
      expect(record?.status).toBe('cancelled');
      expect(record?.error?.code).toBe('llm_cancelled');
      expect(record?.result).toBeNull();
      await expect(
        env.gateway.respondToPermission('caller', {
          requestId: (pending as unknown as PermissionRequest).id,
          decision: 'allow',
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(env.taskStore.get(submitted.taskId)?.status).toBe('cancelled');
    } finally {
      await env.cleanup();
    }
  });
});

describe('LlmGateway per-dispatch admission and durable usage', () => {
  function createLedgerFaultFs(): {
    fs: TaskStoreFs;
    arm: (mode: 'write' | 'sync', options?: { failOutbox?: boolean }) => void;
    heal: () => void;
  } {
    let mode: 'none' | 'write' | 'sync' = 'none';
    let armed = false;
    let failOutbox = false;
    let syncFailurePending = false;
    const fs: TaskStoreFs = {
      ...nodeTaskStoreFs,
      async open(path, flags) {
        if (failOutbox && path.includes('usage-outbox')) {
          throw new Error('disk full outbox');
        }
        const handle = await nodeTaskStoreFs.open(path, flags);
        if (!path.endsWith('usage.log')) return handle;
        return {
          async writeFile(data, encoding) {
            if (mode === 'write' && armed) {
              armed = false;
              throw new Error('disk full before append');
            }
            await handle.writeFile(data, encoding);
            if (mode === 'sync' && armed) syncFailurePending = true;
          },
          async sync() {
            if (mode === 'sync' && syncFailurePending) {
              syncFailurePending = false;
              armed = false;
              throw new Error('disk full after append');
            }
            return handle.sync();
          },
          close() {
            return handle.close();
          },
        };
      },
    };
    return {
      fs,
      arm: (nextMode, options) => {
        mode = nextMode;
        armed = true;
        failOutbox = options?.failOutbox === true;
        syncFailurePending = false;
      },
      heal: () => {
        mode = 'none';
        armed = false;
        failOutbox = false;
        syncFailurePending = false;
      },
    };
  }

  test('refuses a further tool turn when the output allowance is exactly consumed', async () => {
    const provider = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_echo', arguments: { text: 'once' } }],
          usage: usage({ inputTokens: 1, outputTokens: 10, totalTokens: 11, costUsd: 0.001 }),
        });
      }
      return response('should-not-run');
    });
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 60_000, maxOutputTokens: 10 } }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(provider.requests).toHaveLength(1);
      expect(record.usage).toMatchObject({ outputTokens: 10 });
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.001, 9);
    } finally {
      await env.cleanup();
    }
  });

  test('refuses a further tool turn when the task cost allowance is exactly consumed', async () => {
    const provider = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'core_echo', arguments: { text: 'once' } }],
          usage: usage({ costUsd: 0.004, costKnown: true }),
        });
      }
      return response('should-not-run');
    });
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 60_000, maxCostUsd: 0.004 } }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(provider.requests).toHaveLength(1);
      expect(record.usage?.costUsd).toBeCloseTo(0.004, 9);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.004, 9);
    } finally {
      await env.cleanup();
    }
  });

  test('succeeds when the final answer consumes the exact task cost allowance', async () => {
    const provider = makeClient(async () =>
      response('exact-final', { usage: usage({ costUsd: 0.004, costKnown: true }) }),
    );
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ budget: { maxWallMs: 60_000, maxCostUsd: 0.004 } }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('exact-final');
      expect(provider.requests).toHaveLength(1);
      expect(record.usage?.costUsd).toBeCloseTo(0.004, 9);
    } finally {
      await env.cleanup();
    }
  });

  test('propagates exhausted cost errors instead of repairing structured output', async () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const provider = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        return response('1', { usage: usage({ costUsd: 0.004, costKnown: true }) });
      }
      return response('{"answer":"fixed"}');
    });
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          responseSchema: schema,
          budget: { maxWallMs: 60_000, maxCostUsd: 0.004 },
        }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('refuses a repair whose complete messages exceed the input allowance', async () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const provider = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        return response('1', {
          usage: usage({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.001 }),
        });
      }
      return response('{"answer":"fixed"}');
    });
    const env = await setupEnvironment({ client: provider.client });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({
          messages: [{ role: 'user', content: 'x'.repeat(120) }],
          responseSchema: schema,
          budget: { maxWallMs: 60_000, maxInputTokens: 50 },
        }),
      );
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('blocks a waiting tool continuation at the cap and admits after the latest cap rises', async () => {
    let cap = 0.005;
    let toolEntered = false;
    const gate = new Deferred<void>();
    const gatedEcho = coreTool('echo', async (input) => {
      const text = input !== null && typeof input === 'object' && 'text' in input ? input.text : '';
      if (text === 'wait') {
        toolEntered = true;
        await gate.promise;
      }
      return { content: 'echoed' };
    });
    const provider = makeClient(async (request) => {
      const prompt = request.messages[0]?.content ?? '';
      if (prompt === 'slow') {
        return response('slow-done', { usage: usage({ costUsd: 0.006, costKnown: true }) });
      }
      if (prompt === 'gate') {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'gate-1', name: 'core_echo', arguments: { text: 'wait' } }],
          usage: usage({
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            costKnown: true,
          }),
        });
      }
      return response('after-cap', { usage: usage({ costUsd: 0.001, costKnown: true }) });
    });
    const env = await setupEnvironment({
      client: provider.client,
      tools: [gatedEcho],
      spendingCap: () => ({ period: 'daily', capUsd: cap }),
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const waiting = await env.gateway.submitTask(
        'caller',
        submitRequest({ messages: [{ role: 'user', content: 'gate' }] }),
      );
      await waitFor(() => toolEntered);
      const consuming = await env.gateway.submitTask(
        'caller',
        submitRequest({ messages: [{ role: 'user', content: 'slow' }] }),
      );
      await waitFor(() => env.taskStore.get(consuming.taskId)?.status === 'succeeded');
      gate.resolve(undefined);
      await waitFor(() => env.taskStore.get(waiting.taskId)?.status === 'failed');
      const blocked = await env.gateway.getTask('caller', waiting.taskId);
      expect(blocked.error?.code).toBe('llm_budget_exhausted');
      expect(provider.requests).toHaveLength(2);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.006, 9);

      cap = 0.01;
      const admitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ messages: [{ role: 'user', content: 'after-cap' }] }),
      );
      await waitFor(() => env.taskStore.get(admitted.taskId)?.status === 'succeeded');
      expect(provider.requests).toHaveLength(3);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.007, 9);
    } finally {
      await env.cleanup();
    }
  });

  test('reconstructs spend for the current local day and resets after rollover', async () => {
    const provider = makeClient(async () =>
      response('ok', { usage: usage({ costUsd: 0.006, costKnown: true }) }),
    );
    const env = await setupEnvironment({
      client: provider.client,
      spendingCap: { period: 'daily', capUsd: 0.005 },
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const first = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(first.taskId)?.status === 'succeeded');
      await expect(env.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      expect(provider.requests).toHaveLength(1);

      env.clock.now += 24 * 60 * 60 * 1000;
      const next = await env.gateway.submitTask(
        'caller',
        submitRequest({ deadlineAt: iso(env.clock.now + 60_000) }),
      );
      await waitFor(() => env.taskStore.get(next.taskId)?.status === 'succeeded');
      expect(provider.requests).toHaveLength(2);
      const rolled = env.taskStore.usageLedger.period(env.clock.now);
      expect(rolled.knownSpendUsd).toBeCloseTo(0.006, 9);
      expect(rolled.unknownCostCalls).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('counts retried usage once and refuses fallback admission at the cap', async () => {
    const retryProvider = makeClient(async (_request, attempt) => {
      if (attempt === 1) {
        throw providerError('llm_rate_limited', 'slow down', { retryable: true });
      }
      return response('retried', { usage: usage({ costUsd: 0.002, costKnown: true }) });
    });
    const retryEnv = await setupEnvironment({
      client: retryProvider.client,
      retry: { maxAttempts: 3, initialBackoffMs: 100, multiplier: 2, jitterRatio: 0 },
    });
    try {
      const submitted = await retryEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => retryEnv.taskStore.get(submitted.taskId)?.error?.code === 'llm_rate_limited',
      );
      retryEnv.clock.now += 100;
      expect(retryEnv.scheduler.runMin()).toBe(100);
      await waitFor(() => retryEnv.taskStore.get(submitted.taskId)?.status === 'succeeded');
      const record = await retryEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.usage?.costUsd).toBeCloseTo(0.002, 9);
      expect(retryProvider.requests).toHaveLength(2);
      const period = retryEnv.taskStore.usageLedger.period(retryEnv.clock.now);
      expect(period.knownSpendUsd).toBeCloseTo(0.002, 9);
      expect(period.unknownCostCalls).toBe(0);
    } finally {
      await retryEnv.cleanup();
    }

    let cap = 0.01;
    const primary = makeClient(async () => {
      cap = 0;
      throw providerError('llm_unavailable', 'down', { retryable: true });
    });
    const fallback = makeClient(async () => response('should-not-run'));
    const fallbackEnv = await setupEnvironment({
      client: primary.client,
      extraProviders: [{ id: 'p2', type: 'test-fallback', models: [{ id: 'model-b' }] }],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true }),
          fallback: [{ configId: 'p2', model: 'model-b' }],
        },
        purposes: {},
      },
      clients: { p2: fallback.client },
      spendingCap: () => ({ period: 'daily', capUsd: cap }),
      retry: { maxAttempts: 1, initialBackoffMs: 100, jitterRatio: 0 },
    });
    try {
      const submitted = await fallbackEnv.gateway.submitTask('caller', submitRequest());
      await waitFor(() => fallbackEnv.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await fallbackEnv.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_budget_exhausted');
      expect(primary.requests).toHaveLength(1);
      expect(fallback.requests).toHaveLength(0);
    } finally {
      await fallbackEnv.cleanup();
    }
  });

  test('preserves reported usage when a task is cancelled during a tool call', async () => {
    const toolSignal: { current: AbortSignal | null } = { current: null };
    const hangingTool = coreTool('hang', async (_input, context) => {
      toolSignal.current = context.signal;
      return new Promise(() => undefined);
    });
    const turnUsage = usage({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      costUsd: 0.003,
      costKnown: true,
    });
    const provider = makeClient(async () =>
      response('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-hang', name: 'core_hang', arguments: { text: 'wait' } }],
        usage: turnUsage,
      }),
    );
    const env = await setupEnvironment({
      client: provider.client,
      tools: [hangingTool],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: true,
            preapproved: [{ kind: 'tool', name: 'hang' }],
          }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => toolSignal.current !== null);
      await env.gateway.cancelTask('caller', submitted.taskId);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'cancelled');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.usage).toEqual(turnUsage);
      expect(toolSignal.current?.aborted).toBe(true);
      const period = env.taskStore.usageLedger.period(env.clock.now);
      expect(period.knownSpendUsd).toBeCloseTo(0.003, 9);
      expect(period.unknownCostCalls).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps cancelled spend and unknown counts across task pruning and restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-restart-'));
    const toolSignal: { current: AbortSignal | null } = { current: null };
    const hangingTool = coreTool('hang', async (_input, context) => {
      toolSignal.current = context.signal;
      return new Promise(() => undefined);
    });
    let mode: 'first' | 'cancelled' | 'unknown' = 'first';
    const provider = makeClient(async () => {
      if (mode === 'first') {
        return response('first', { usage: usage({ costUsd: 0.004, costKnown: true }) });
      }
      if (mode === 'cancelled') {
        return response('', {
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-hang', name: 'core_hang', arguments: { text: 'wait' } }],
          usage: usage({ costUsd: 0.003, costKnown: true }),
        });
      }
      return response('unknown', { usage: usage({ costUsd: null, costKnown: false }) });
    });
    const env = await setupEnvironment({
      client: provider.client,
      dataDir: dir,
      removeDirOnCleanup: false,
      retention: { ttlMs: 10 },
      tools: [hangingTool],
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: true,
            preapproved: [{ kind: 'tool', name: 'hang' }],
          }),
        },
        purposes: {},
      },
    });
    const taskIds: string[] = [];
    try {
      mode = 'first';
      const first = await env.gateway.submitTask('caller', submitRequest());
      taskIds.push(first.taskId);
      await waitFor(() => env.taskStore.get(first.taskId)?.status === 'succeeded');

      mode = 'cancelled';
      const cancelled = await env.gateway.submitTask('caller', submitRequest());
      taskIds.push(cancelled.taskId);
      await waitFor(() => toolSignal.current !== null);
      await env.gateway.cancelTask('caller', cancelled.taskId);
      await waitFor(() => env.taskStore.get(cancelled.taskId)?.status === 'cancelled');
      expect((await env.gateway.getTask('caller', cancelled.taskId)).usage?.costUsd).toBeCloseTo(
        0.003,
        9,
      );

      mode = 'unknown';
      const unknown = await env.gateway.submitTask('caller', submitRequest());
      taskIds.push(unknown.taskId);
      await waitFor(() => env.taskStore.get(unknown.taskId)?.status === 'succeeded');

      const beforePrune = env.taskStore.usageLedger.period(env.clock.now);
      expect(beforePrune.knownSpendUsd).toBeCloseTo(0.007, 9);
      expect(beforePrune.unknownCostCalls).toBe(1);
      const evicted = env.taskStore.pruneRetention(BASE_TIME + 1000);
      expect(evicted.sort()).toEqual([...taskIds].sort());
      expect(env.taskStore.recordCount).toBe(0);
      await env.taskStore.usageLedger.flush().catch(() => undefined);
      const afterPrune = env.taskStore.usageLedger.period(env.clock.now);
      expect(afterPrune.knownSpendUsd).toBeCloseTo(0.007, 9);
      expect(afterPrune.unknownCostCalls).toBe(1);
    } finally {
      await env.cleanup();
    }

    let cap = 0.007;
    const restartedProvider = makeClient(async () =>
      response('restarted', { usage: usage({ costUsd: 0.001, costKnown: true }) }),
    );
    const restarted = await setupEnvironment({
      client: restartedProvider.client,
      dataDir: dir,
      spendingCap: () => ({ period: 'daily', capUsd: cap }),
    });
    try {
      const restored = restarted.taskStore.usageLedger.period(BASE_TIME);
      expect(restored.knownSpendUsd).toBeCloseTo(0.007, 9);
      expect(restored.unknownCostCalls).toBe(1);
      await expect(restarted.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      expect(restartedProvider.requests).toHaveLength(0);
      cap = 0.008;
      const admitted = await restarted.gateway.submitTask('caller', submitRequest());
      await waitFor(() => restarted.taskStore.get(admitted.taskId)?.status === 'succeeded');
      expect(restartedProvider.requests).toHaveLength(1);
      expect(restarted.taskStore.usageLedger.period(restarted.clock.now).knownSpendUsd).toBeCloseTo(
        0.008,
        9,
      );
    } finally {
      await restarted.cleanup();
    }
  });

  test('replays a pre-append settlement failure after manual recovery and blocks at cap', async () => {
    const fault = createLedgerFaultFs();
    const provider = makeClient(async () =>
      response('ok', { usage: usage({ costUsd: 0.005, costKnown: true }) }),
    );
    const env = await setupEnvironment({
      client: provider.client,
      taskStoreFs: fault.fs,
      spendingCap: { period: 'daily', capUsd: 0.005 },
      retry: { maxAttempts: 3, initialBackoffMs: 10, jitterRatio: 0 },
      gatewayExtras: { storageRecovery: { initialDelayMs: 1000, maxDelayMs: 1000, multiplier: 1 } },
    });
    try {
      fault.arm('write', { failOutbox: true });
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().pendingUsageSettlements === 1);
      expect(env.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        operation: 'usage-settlement',
        pendingUsageSettlements: 1,
      });
      expect(env.taskStore.usageLedger.pendingOutboxCount).toBe(0);
      expect(provider.requests).toHaveLength(1);
      expect(env.scheduler.delays()).toContain(1000);
      await expect(env.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_unavailable',
      });
      expect(provider.requests).toHaveLength(1);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBe(0);

      fault.heal();
      expect(await env.gateway.reopenStorage()).toBe(true);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      expect(env.gateway.getRecoveryStatus().pendingUsageSettlements).toBe(0);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.005, 9);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.error?.code).toBe('llm_unavailable');
      expect(record.usage?.costUsd).toBeCloseTo(0.005, 9);

      await expect(env.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('deduplicates a post-write sync failure on probe recovery and blocks at cap', async () => {
    const fault = createLedgerFaultFs();
    const provider = makeClient(async () =>
      response('ok', { usage: usage({ costUsd: 0.005, costKnown: true }) }),
    );
    const env = await setupEnvironment({
      client: provider.client,
      taskStoreFs: fault.fs,
      spendingCap: { period: 'daily', capUsd: 0.005 },
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
      gatewayExtras: { storageRecovery: { initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 } },
    });
    try {
      fault.arm('sync');
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().pendingUsageSettlements === 1);
      expect(env.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        pendingUsageSettlements: 1,
      });
      expect(provider.requests).toHaveLength(1);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBe(0);

      fault.heal();
      expect(env.scheduler.runMin()).toBe(10);
      await waitFor(() => env.gateway.getRecoveryStatus().state === 'ready');
      expect(env.gateway.getRecoveryStatus().pendingUsageSettlements).toBe(0);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.005, 9);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');

      await expect(env.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      expect(provider.requests).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  test('recovers an outbox-fallback settlement on restart and enforces the cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-outbox-'));
    const fault = createLedgerFaultFs();
    let cost = 0.004;
    const provider = makeClient(async () =>
      response('ok', { usage: usage({ costUsd: cost, costKnown: true }) }),
    );
    const env = await setupEnvironment({
      client: provider.client,
      dataDir: dir,
      removeDirOnCleanup: false,
      taskStoreFs: fault.fs,
      spendingCap: { period: 'daily', capUsd: 0.008 },
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const first = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(first.taskId)?.status === 'succeeded');
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.004, 9);

      fault.arm('write');
      await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.gateway.getRecoveryStatus().pendingUsageSettlements === 1);
      expect(provider.requests).toHaveLength(2);
      expect(env.gateway.getRecoveryStatus()).toMatchObject({
        state: 'degraded',
        admissionPaused: true,
        pendingUsageSettlements: 1,
      });
      expect(env.taskStore.usageLedger.pendingOutboxCount).toBe(1);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.004, 9);
    } finally {
      await env.cleanup();
    }

    cost = 0.001;
    const restartedProvider = makeClient(async () =>
      response('restarted', { usage: usage({ costUsd: cost, costKnown: true }) }),
    );
    const restarted = await setupEnvironment({
      client: restartedProvider.client,
      dataDir: dir,
      spendingCap: { period: 'daily', capUsd: 0.008 },
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const restored = restarted.taskStore.usageLedger.period(restarted.clock.now);
      expect(restored.knownSpendUsd).toBeCloseTo(0.008, 9);
      expect(restored.unknownCostCalls).toBe(0);
      expect(restarted.taskStore.usageLedger.pendingOutboxCount).toBe(0);
      await expect(restarted.gateway.submitTask('caller', submitRequest())).rejects.toMatchObject({
        code: 'llm_budget_exhausted',
      });
      expect(restartedProvider.requests).toHaveLength(0);
    } finally {
      await restarted.cleanup();
    }
  });

  test('retains task usage when cancelled while ledger settlement is in flight', async () => {
    const gate = new Deferred<void>();
    let ledgerWriteStarted = false;
    let holdNextLedgerWrite = true;
    const fs: TaskStoreFs = {
      ...nodeTaskStoreFs,
      async open(path, flags) {
        const handle = await nodeTaskStoreFs.open(path, flags);
        if (!path.endsWith('usage.log')) return handle;
        return {
          async writeFile(data, encoding) {
            await handle.writeFile(data, encoding);
            if (holdNextLedgerWrite) {
              holdNextLedgerWrite = false;
              ledgerWriteStarted = true;
              await gate.promise;
            }
          },
          sync() {
            return handle.sync();
          },
          close() {
            return handle.close();
          },
        };
      },
    };
    const turnUsage = usage({ costUsd: 0.003, costKnown: true });
    const provider = makeClient(async () => response('done', { usage: turnUsage }));
    const env = await setupEnvironment({
      client: provider.client,
      taskStoreFs: fs,
      retry: { maxAttempts: 1, initialBackoffMs: 10, jitterRatio: 0 },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => ledgerWriteStarted);
      await env.gateway.cancelTask('caller', submitted.taskId);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'cancelled');
      gate.resolve(undefined);
      await waitFor(() => env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd > 0);
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.status).toBe('cancelled');
      expect(record.usage).toEqual(turnUsage);
      expect(provider.requests).toHaveLength(1);
      expect(env.taskStore.usageLedger.period(env.clock.now).knownSpendUsd).toBeCloseTo(0.003, 9);
      expect(env.gateway.getRecoveryStatus().state).toBe('ready');
    } finally {
      await env.cleanup();
    }
  });
});

async function listWorkspaceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const directory = stack.pop();
    if (!directory) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else files.push(path);
    }
  }
  return files;
}

describe('LlmGateway program authoring workspace provisioning', () => {
  test('provisions a granted task workspace with shim, skill and task-only env without owner secrets', async () => {
    const port = new FakePort();
    let child: FakeChild | null = null;
    port.onSpawn = (record) => {
      child = record.child;
    };
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const ownerToken = 'owner-runtime-token-sentinel';
    const cliEntry = '/opt/ophinion/cli/main.js';
    const env = await setupHarnessEnvironment(port, {
      extraGateway: {
        tokenRegistry: tokens,
        mcpEndpoint: endpoint,
        getMcpEndpointUrl: () => 'http://127.0.0.1:4567/internal/mcp',
        cliEntry,
        redactionSecrets: [ownerToken],
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      const spawned = port.spawns[0];
      const spawnedChild = child as FakeChild | null;
      const workspace = spawned?.options.cwd;
      if (!spawned || !spawnedChild || !workspace) throw new Error('harness child did not spawn');
      const spawnedEnv = spawned.options.env ?? {};
      const taskToken = spawnedEnv[TASK_MCP_TOKEN_ENV];
      expect(taskToken).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(taskToken).not.toBe(ownerToken);
      expect(spawnedEnv[TASK_MCP_URL_ENV]).toBe('http://127.0.0.1:4567/internal/mcp');
      expect(spawnedEnv.PATH?.startsWith(`${join(workspace, '.ophinion/bin')}:`)).toBe(true);
      expect(spawned.args.join(' ')).not.toContain(taskToken ?? '');
      expect(spawned.args.join(' ')).not.toContain(ownerToken);

      const skillPath = join(workspace, '.ophinion/skills/program-authoring/SKILL.md');
      const shimPath = join(workspace, '.ophinion/bin/ophinion');
      expect(await readFile(skillPath, 'utf8')).toBe(PROGRAM_AUTHORING_SKILL);
      const shim = await readFile(shimPath, 'utf8');
      expect(shim).toContain(cliEntry);
      expect(shim).not.toContain(taskToken ?? '');
      expect(shim).not.toContain(ownerToken);
      expect((await stat(shimPath)).mode & 0o111).not.toBe(0);
      for (const file of await listWorkspaceFiles(workspace)) {
        const content = await readFile(file, 'utf8');
        expect(content).not.toContain(ownerToken);
        if (file.includes('.ophinion/skills') || file.includes('.ophinion/bin')) {
          expect(content).not.toContain(taskToken ?? '');
        }
      }
      expect(JSON.stringify(spawnedEnv)).not.toContain(ownerToken);
      expect(spawnedEnv.OPHINION_OWNER_TOKEN).toBeUndefined();

      emitLine(spawnedChild, { type: 'result', result: 'done' });
      spawnedChild.exit(0, null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      await waitFor(() => env.workspaces.listHandles().length === 0);
      expect(port.spawns).toHaveLength(1);

      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(JSON.stringify(record)).not.toContain(taskToken ?? '');
      expect(JSON.stringify(record)).not.toContain(ownerToken);
      expect(JSON.stringify(env.logs)).not.toContain(taskToken ?? '');
      expect(JSON.stringify(env.logs)).not.toContain(ownerToken);

      const afterEnd = await endpoint.handleRequest({
        authorization: `Bearer ${taskToken}`,
        body: { jsonrpc: '2.0', id: '1', method: 'tools/list' },
      });
      expect(afterEnd.status).toBe(401);
    } finally {
      await env.cleanup();
    }
  });

  test('does not provision CLI files or env when the task has no program authoring grant', async () => {
    const port = new FakePort();
    let child: FakeChild | null = null;
    port.onSpawn = (record) => {
      child = record.child;
    };
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const ownerToken = 'owner-runtime-token-sentinel';
    const env = await setupHarnessEnvironment(port, {
      capabilities: { ...HARNESS_CAPS, coreMcpTools: false },
      toolPolicy: toolPolicy({
        harnessTier: 'workspace',
        coreTools: false,
        unmatched: 'deny',
      }),
      grants: (grants) => grants.setRouteGrants('default', { harnessTier: 'workspace' }),
      extraGateway: {
        tokenRegistry: tokens,
        mcpEndpoint: endpoint,
        mcpEndpointUrl: 'http://127.0.0.1:4567/internal/mcp',
        redactionSecrets: [ownerToken],
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      const spawned = port.spawns[0];
      const spawnedChild = child as FakeChild | null;
      const workspace = spawned?.options.cwd;
      if (!spawned || !spawnedChild || !workspace) throw new Error('harness child did not spawn');
      const spawnedEnv = spawned.options.env ?? {};
      expect(spawnedEnv[TASK_MCP_TOKEN_ENV]).toBeUndefined();
      expect(spawnedEnv[TASK_MCP_URL_ENV]).toBeUndefined();
      expect(spawnedEnv.PATH).not.toContain(join(workspace, '.ophinion/bin'));
      await expect(stat(join(workspace, '.ophinion'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.stringify(spawnedEnv)).not.toContain(ownerToken);
      expect(tokens.activeCount).toBe(0);

      emitLine(spawnedChild, { type: 'result', result: 'done' });
      spawnedChild.exit(0, null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
    } finally {
      await env.cleanup();
    }
  });

  test('shared workspaces retain provisioned files after release while task tokens are revoked on cancel', async () => {
    const port = new FakePort();
    let child: FakeChild | null = null;
    port.onSpawn = (record) => {
      child = record.child;
    };
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const env = await setupHarnessEnvironment(port, {
      extraGateway: {
        tokenRegistry: tokens,
        mcpEndpoint: endpoint,
        mcpEndpointUrl: 'http://127.0.0.1:4567/internal/mcp',
      },
    });
    try {
      const submitted = await env.gateway.submitTask(
        'caller',
        submitRequest({ workspace: { kind: 'shared', id: 'shared-program' } }),
      );
      await waitFor(() => port.spawns.length > 0);
      const spawned = port.spawns[0];
      const workspace = spawned?.options.cwd;
      if (!child || !spawned || !workspace) throw new Error('harness child did not spawn');
      const taskToken = (spawned.options.env ?? {})[TASK_MCP_TOKEN_ENV];
      expect(taskToken).toBeDefined();
      const skillPath = join(workspace, '.ophinion/skills/program-authoring/SKILL.md');
      const shimPath = join(workspace, '.ophinion/bin/ophinion');
      await stat(skillPath);
      await stat(shimPath);

      const cancelled = await env.gateway.cancelTask('caller', submitted.taskId);
      expect(cancelled).toMatchObject({ status: 'cancelled', cancelled: true });
      await waitFor(() => env.workspaces.listHandles().length === 0);
      await expect(stat(skillPath)).resolves.toBeDefined();
      await expect(stat(shimPath)).resolves.toBeDefined();
      const afterCancel = await endpoint.handleRequest({
        authorization: `Bearer ${taskToken}`,
        body: { jsonrpc: '2.0', id: '1', method: 'tools/list' },
      });
      expect(afterCancel.status).toBe(401);
      expect(await readFile(skillPath, 'utf8')).not.toContain(taskToken ?? '');
    } finally {
      await env.cleanup();
    }
  });

  test('executes a preapproved program apply through core tools and records audit entries', async () => {
    const programDocument = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        {
          id: 'javascript-scope',
          title: 'Lexical scope',
          topic: 'javascript',
          prerequisites: [],
        },
      ],
    };
    const commit = vi.fn(async () => ({ status: 'accepted' as const, syncId: 41 }));
    const tools = new ToolRegistry();
    registerProgramAuthoringTools(tools, {
      learning: { conceptViews: () => [], commitProgramIntent: commit },
    });
    const learningIds: number[] = [];
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        learningIds.push(1);
        return response('program-applied');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'program-call-1',
            name: 'core_program_apply',
            arguments: { document: programDocument },
          },
        ],
      });
    });
    const env = await setupEnvironment({
      client: provider.client,
      tools: tools.list(),
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({
            coreTools: true,
            preapproved: [{ kind: 'tool', name: 'program.apply' }],
            unmatched: 'deny',
          }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(commit).toHaveBeenCalledTimes(1);
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.result?.text).toBe('program-applied');
      expect(learningIds).toHaveLength(1);
      expect(record.toolCalls.events).toEqual([
        expect.objectContaining({
          callId: 'program-call-1',
          name: 'core_program_apply',
          source: { kind: 'core' },
          category: 'other',
          status: 'succeeded',
        }),
      ]);
      expect(env.logs.some((entry) => entry.event === 'llm.tool.call')).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test('asks permission for an unmatched program apply and denies without mutating graph', async () => {
    const programDocument = {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        {
          id: 'javascript-scope',
          title: 'Lexical scope',
          topic: 'javascript',
          prerequisites: [],
        },
      ],
    };
    const commit = vi.fn(async () => ({ status: 'accepted' as const, syncId: 42 }));
    const tools = new ToolRegistry();
    registerProgramAuthoringTools(tools, {
      learning: { conceptViews: () => [], commitProgramIntent: commit },
    });
    const provider = makeClient(async (request) => {
      if (request.messages.some((message) => message.role === 'tool')) {
        return response('permission-denied-done');
      }
      return response('', {
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'program-call-2',
            name: 'core_program_apply',
            arguments: { document: programDocument },
          },
        ],
      });
    });
    const env = await setupEnvironment({
      client: provider.client,
      tools: tools.list(),
      routing: {
        defaultRoute: {
          configId: 'p1',
          model: 'model-a',
          toolPolicy: toolPolicy({ coreTools: true, unmatched: 'ask', preapproved: [] }),
        },
        purposes: {},
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'awaiting_permission');
      const pending = env.permissions.listPending()[0];
      if (!pending) throw new Error('missing permission request');
      await env.gateway.respondToPermission('caller', {
        requestId: pending.id,
        decision: 'deny',
      });
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'succeeded');
      expect(commit).not.toHaveBeenCalled();
      const record = await env.gateway.getTask('caller', submitted.taskId);
      expect(record.toolCalls.events).toEqual([
        expect.objectContaining({
          callId: 'program-call-2',
          name: 'core_program_apply',
          status: 'denied',
        }),
      ]);
      expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    } finally {
      await env.cleanup();
    }
  });

  test('revokes task credentials and removes ephemeral workspace files when the harness fails', async () => {
    const port = new FakePort();
    let child: FakeChild | null = null;
    port.onSpawn = (record) => {
      child = record.child;
    };
    const tokens = new TaskMcpTokenRegistry();
    const endpoint = new TaskMcpEndpoint({ tokenRegistry: tokens });
    const env = await setupHarnessEnvironment(port, {
      extraGateway: {
        tokenRegistry: tokens,
        mcpEndpoint: endpoint,
        getMcpEndpointUrl: () => 'http://127.0.0.1:4567/internal/mcp',
      },
    });
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => port.spawns.length > 0);
      const spawned = port.spawns[0];
      const spawnedChild = child as FakeChild | null;
      const workspace = spawned?.options.cwd;
      if (!spawned || !spawnedChild || !workspace) throw new Error('harness child did not spawn');
      const taskToken = (spawned.options.env ?? {})[TASK_MCP_TOKEN_ENV];
      expect(taskToken).toBeDefined();
      emitLine(spawnedChild, { type: 'result', is_error: true, result: 'authentication failed' });
      spawnedChild.exit(1, null);
      await waitFor(() => env.taskStore.get(submitted.taskId)?.status === 'failed');
      await waitFor(() => env.workspaces.listHandles().length === 0);
      await expect(stat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
      const afterFailure = await endpoint.handleRequest({
        authorization: `Bearer ${taskToken}`,
        body: { jsonrpc: '2.0', id: '1', method: 'tools/list' },
      });
      expect(afterFailure.status).toBe(401);
      expect(JSON.stringify(env.logs)).not.toContain(taskToken ?? '');
    } finally {
      await env.cleanup();
    }
  });
});
