import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type {
  JsonSchema,
  ProviderCapabilities,
  ProviderConfig,
  RoutingConfig,
  TaskRecord,
  TaskSubmitRequest,
  TaskUsage,
  ToolPolicy,
} from '@ophinion/protocol/llm';
import { LlmGateway, type LlmGatewayOptions } from './gateway.js';
import { GrantStore } from './grants.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry } from './registry.js';
import { TaskStore } from './task-store.js';
import { ToolRegistry, type ToolRegistration } from './tools.js';
import { WorkspaceManager } from './workspace.js';
import { providerError } from './providers/types.js';
import type { ProviderClient, ProviderRequest, ProviderResponse } from './providers/types.js';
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

async function waitFor(predicate: () => boolean, message = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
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
  handler: (request: ProviderRequest, attempt: number) => Promise<ProviderResponse>;
  requests: ProviderRequest[];
  client: ProviderClient;
}

function makeClient(
  handler: (request: ProviderRequest, attempt: number) => Promise<ProviderResponse>,
): FakeProviderSetup {
  const requests: ProviderRequest[] = [];
  let attempts = 0;
  const client: ProviderClient = {
    async generate(request) {
      attempts += 1;
      requests.push(request);
      return handler(request, attempts);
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
  } = {},
): Promise<TestEnvironment> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-'));
  const clock = { now: BASE_TIME };
  const scheduler = new FakeScheduler();
  const logs: StructuredLogEntry[] = [];
  const errors: { error: unknown; operation: string }[] = [];
  const secrets = new Map<string, string>();
  const taskStore = new TaskStore({
    dataDir: dir,
    clock: () => clock.now,
    reporter: () => undefined,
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

  const gateway = new LlmGateway({
    clock: () => clock.now,
    scheduler,
    idFactory: (() => {
      let next = 0;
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
    clients,
    routing,
    cleanup: async () => {
      await gateway.shutdown().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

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
    extraGateway?: Partial<LlmGatewayOptions>;
  } = {},
): Promise<TestEnvironment> {
  const env = await setupEnvironment({
    providerType: 'claude-code',
    capabilities: HARNESS_CAPS,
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
