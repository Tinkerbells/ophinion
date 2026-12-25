import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type {
  ProviderCapabilities,
  RoutingConfig,
  TaskStatus,
  TaskSubmitRequest,
  TaskUsage,
} from '@ophinion/protocol/llm';
import { LlmGateway, type LlmGatewayOptions } from './gateway.js';
import { GrantStore } from './grants.js';
import type { TaskEvent } from './events.js';
import { ProviderRegistry } from './registry.js';
import { TaskStore } from './task-store.js';
import { providerError, type ProviderClient, type ProviderResponse } from './providers/types.js';

const BASE_TIME = Date.parse('2026-12-25T12:00:00.000Z');
// eslint-disable-next-line sonarjs/no-clear-text-protocols
const TEST_BASE_URL = 'http://test';

const CAPS: ProviderCapabilities = {
  structuredOutput: true,
  streaming: false,
  vision: false,
  toolCalling: false,
  harnessTools: false,
  coreMcpTools: false,
  webTools: false,
  toolCategories: ['other'],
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
  for (let i = 0; i < 2000; i += 1) {
    if (predicate()) return;
    await flushImmediate();
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function response(text = 'ok'): ProviderResponse {
  return { text, toolCalls: [], usage: USAGE, finishReason: 'stop' };
}

function submitRequest(patch: Partial<TaskSubmitRequest> = {}): TaskSubmitRequest {
  return {
    idempotencyKey: `key-${Math.random().toString(36).slice(2)}`,
    purpose: 'chat',
    messages: [{ role: 'user', content: 'prompt-secret' }],
    budget: { maxWallMs: 60_000 },
    deadlineAt: new Date(BASE_TIME + 60_000).toISOString(),
    ...patch,
  };
}

function blockingClient(gates: Deferred<ProviderResponse>[]): ProviderClient {
  return {
    generate(_request, options) {
      if (options?.signal?.aborted) {
        return Promise.reject(providerError('llm_cancelled', 'aborted', { retryable: false }));
      }
      const gate = new Deferred<ProviderResponse>();
      gates.push(gate);
      options?.signal?.addEventListener(
        'abort',
        () => gate.reject(providerError('llm_cancelled', 'aborted', { retryable: false })),
        { once: true },
      );
      return gate.promise;
    },
  };
}

interface ObservationEnvironment {
  gateway: LlmGateway;
  taskStore: TaskStore;
  clock: { now: number };
  gates: Deferred<ProviderResponse>[];
  errors: { error: unknown; operation: string }[];
  cleanup: () => Promise<void>;
}

async function setupEnvironment(
  options: {
    client?: ProviderClient;
    maxEventBuffers?: number;
    maxTaskEventSubscriptions?: number;
    queueConcurrency?: number;
    queueCapacity?: number;
    retention?: { maxCompleted?: number; ttlMs?: number };
  } = {},
): Promise<ObservationEnvironment> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-gateway-observation-'));
  const clock = { now: BASE_TIME };
  const taskStore = new TaskStore({
    dataDir: dir,
    clock: () => clock.now,
    reporter: () => undefined,
    ...(options.retention !== undefined ? { retention: options.retention } : {}),
  });
  await taskStore.load();
  const grants = new GrantStore({ clock: () => clock.now });
  grants.setCallerGrants('caller', ['llm.generate']);
  grants.setCallerGrants('caller-2', ['llm.generate']);

  const registry = new ProviderRegistry({
    now: () => new Date(clock.now),
    reportError: () => undefined,
  });
  registry.register({
    type: 'test-provider',
    label: 'Test Provider',
    configFields: [{ kind: 'text', key: 'baseUrl', label: 'Base URL' }],
    createAdapter: () => ({
      capabilities: () => CAPS,
      status: async () => ({ state: 'ready' }),
      listCatalog: async () => ({
        models: [
          {
            id: 'model-a',
            label: 'model-a',
            supportsTools: false,
            supportsStructuredOutput: true,
            supportsVision: false,
          },
        ],
      }),
    }),
  });
  registry.upsertConfig({
    id: 'p1',
    type: 'test-provider',
    label: 'P1',
    enabled: true,
    settings: { baseUrl: TEST_BASE_URL },
    tools: { enabled: false, disabledTools: [] },
  });
  await registry.refreshCatalog('p1');

  const routing: RoutingConfig = {
    defaultRoute: { configId: 'p1', model: 'model-a' },
    purposes: {},
  };
  const client = options.client ?? { generate: async () => response() };
  const gates: Deferred<ProviderResponse>[] = [];
  const errors: { error: unknown; operation: string }[] = [];
  let nextId = 0;
  const gateway = new LlmGateway({
    clock: () => clock.now,
    idFactory: () => `task-${++nextId}`,
    providers: registry,
    getRoutingConfig: () => routing,
    grants,
    taskStore,
    clientFactory: (config) => (config.id === 'p1' ? client : undefined),
    logSink: { write: () => undefined },
    onError: (error, context) => errors.push({ error, operation: context.operation }),
    maxEventBuffers: options.maxEventBuffers,
    maxTaskEventSubscriptions: options.maxTaskEventSubscriptions,
    queueConcurrency: options.queueConcurrency,
    queueCapacity: options.queueCapacity,
  } as LlmGatewayOptions);
  return {
    gateway,
    taskStore,
    clock,
    gates,
    errors,
    cleanup: async () => {
      await gateway.shutdown().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

interface GatewayInternals {
  lastStatus: Map<string, TaskStatus>;
  eventBuffers: Map<string, unknown>;
  eventSubscriptions: { size: number };
}

function internals(gateway: LlmGateway): GatewayInternals {
  return gateway as unknown as GatewayInternals;
}

describe('LlmGateway task observation', () => {
  test('delivers terminal outcome once to a queued subscriber across history eviction', async () => {
    const gates: Deferred<ProviderResponse>[] = [];
    const env = await setupEnvironment({
      client: blockingClient(gates),
      maxEventBuffers: 2,
      queueConcurrency: 1,
    });
    try {
      const first = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 1, 'first task provider call');

      const target = await env.gateway.submitTask('caller', submitRequest());
      const received: TaskEvent[] = [];
      const unsubscribe = env.gateway.subscribeTaskEvents(target.taskId, 'caller', (event) =>
        received.push(event),
      );

      for (let index = 0; index < 3; index += 1) {
        await env.gateway.submitTask('caller', submitRequest());
      }
      expect(internals(env.gateway).lastStatus.has(target.taskId)).toBe(false);
      expect(internals(env.gateway).lastStatus.size).toBeLessThanOrEqual(2);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(1);

      gates[0]?.resolve(response('first'));
      await waitFor(
        () => env.taskStore.get(first.taskId)?.status === 'succeeded',
        'first task completion',
      );
      await waitFor(() => gates.length === 2, 'target provider call');
      gates[1]?.resolve(response('target'));
      await waitFor(
        () => env.taskStore.get(target.taskId)?.status === 'succeeded',
        'target task completion',
      );

      expect(
        received.filter((event) => event.kind === 'finished').map((event) => event.status),
      ).toEqual(['succeeded']);
      expect(
        received.filter((event) => event.kind === 'status').map((event) => event.status),
      ).toEqual(['running', 'succeeded']);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
      unsubscribe();
    } finally {
      await env.cleanup();
    }
  });

  test('caps live subscription admission and releases on unsubscribe', async () => {
    const gates: Deferred<ProviderResponse>[] = [];
    const env = await setupEnvironment({
      client: blockingClient(gates),
      maxTaskEventSubscriptions: 2,
      queueConcurrency: 1,
    });
    try {
      const first = await env.gateway.submitTask('caller', submitRequest());
      const second = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 1, 'first task provider call');

      const firstOff = env.gateway.subscribeTaskEvents(first.taskId, 'caller', () => undefined);
      const secondOff = env.gateway.subscribeTaskEvents(second.taskId, 'caller', () => undefined);
      let thrown: unknown;
      try {
        env.gateway.subscribeTaskEvents(second.taskId, 'caller', () => undefined);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: 'queue_full' });
      thrown = undefined;
      try {
        env.gateway.subscribeTaskEvents(second.taskId, 'caller-2', () => undefined);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: 'not_found' });

      firstOff();
      env.gateway.subscribeTaskEvents(first.taskId, 'caller', () => undefined);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(2);

      const received: TaskEvent[] = [];
      secondOff();
      env.gateway.subscribeTaskEvents(second.taskId, 'caller', (event) => received.push(event));
      gates[0]?.resolve(response('first'));
      await waitFor(
        () => env.taskStore.get(first.taskId)?.status === 'succeeded',
        'first task completion',
      );
      await waitFor(() => gates.length === 2, 'second task provider call');
      gates[1]?.resolve(response('second'));
      await waitFor(
        () => env.taskStore.get(second.taskId)?.status === 'succeeded',
        'second task completion',
      );
      expect(received.some((event) => event.kind === 'finished')).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test('does not consume live slots for already finished tasks', async () => {
    const gates: Deferred<ProviderResponse>[] = [];
    let calls = 0;
    const client: ProviderClient = {
      generate(_request, options) {
        calls += 1;
        if (calls === 1) return Promise.resolve(response('first'));
        if (options?.signal?.aborted) {
          return Promise.reject(providerError('llm_cancelled', 'aborted', { retryable: false }));
        }
        const gate = new Deferred<ProviderResponse>();
        gates.push(gate);
        options?.signal?.addEventListener(
          'abort',
          () => gate.reject(providerError('llm_cancelled', 'aborted', { retryable: false })),
          { once: true },
        );
        return gate.promise;
      },
    };
    const env = await setupEnvironment({
      client,
      maxTaskEventSubscriptions: 1,
      queueConcurrency: 1,
    });
    try {
      const finished = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(
        () => env.taskStore.get(finished.taskId)?.status === 'succeeded',
        'first task completion',
      );
      const history = env.gateway.taskEvents(finished.taskId, 'caller').events;
      expect(history.at(-1)).toMatchObject({ kind: 'finished', status: 'succeeded' });

      const received: TaskEvent[] = [];
      const unsubscribe = env.gateway.subscribeTaskEvents(finished.taskId, 'caller', (event) =>
        received.push(event),
      );
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
      unsubscribe();
      expect(env.gateway.taskEvents(finished.taskId, 'caller').events).toEqual(history);
      expect(received).toEqual([]);

      const active = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 1, 'second task provider call');
      const off = env.gateway.subscribeTaskEvents(active.taskId, 'caller', () => undefined);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(1);
      off();
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('unsubscribe stops live delivery and releases shutdown subscriptions', async () => {
    const gates: Deferred<ProviderResponse>[] = [];
    const env = await setupEnvironment({
      client: blockingClient(gates),
      queueConcurrency: 1,
    });
    try {
      const first = await env.gateway.submitTask('caller', submitRequest());
      await waitFor(() => gates.length === 1, 'provider call');
      const received: TaskEvent[] = [];
      let thrown: unknown;
      const unsubscribe = env.gateway.subscribeTaskEvents(first.taskId, 'caller', (event) =>
        received.push(event),
      );
      unsubscribe();
      unsubscribe();
      await env.gateway.cancelTask('caller', first.taskId);
      await waitFor(
        () => env.taskStore.get(first.taskId)?.status === 'cancelled',
        'task cancellation',
      );
      expect(received).toEqual([]);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);

      const second = await env.gateway.submitTask('caller', submitRequest());
      env.gateway.subscribeTaskEvents(second.taskId, 'caller', (event) => received.push(event));
      await env.gateway.shutdown();
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
      thrown = undefined;
      try {
        env.gateway.subscribeTaskEvents(second.taskId, 'caller', () => undefined);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: 'llm_cancelled' });
      expect(received.filter((event) => event.kind === 'finished').length).toBeLessThanOrEqual(1);
    } finally {
      await env.cleanup();
    }
  });

  test('isolates subscriber failures from task completion', async () => {
    const env = await setupEnvironment();
    try {
      const submitted = await env.gateway.submitTask('caller', submitRequest());
      const received: TaskEvent[] = [];
      env.gateway.subscribeTaskEvents(submitted.taskId, 'caller', () => {
        throw new Error('subscriber failed');
      });
      env.gateway.subscribeTaskEvents(submitted.taskId, 'caller', (event) => received.push(event));
      await waitFor(
        () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
        'task completion',
      );
      expect(received.some((event) => event.kind === 'finished')).toBe(true);
      expect(env.errors.some((entry) => entry.operation === 'events')).toBe(true);
      expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('retires lastStatus on completion and history pruning while bounding retained history', async () => {
    const env = await setupEnvironment({ maxEventBuffers: 2 });
    try {
      for (let index = 0; index < 5; index += 1) {
        const submitted = await env.gateway.submitTask('caller', submitRequest());
        await waitFor(
          () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
          `task ${index} completion`,
        );
        expect(internals(env.gateway).lastStatus.size).toBe(0);
        await env.gateway.taskEvents(submitted.taskId, 'caller');
        expect(internals(env.gateway).eventBuffers.size).toBeLessThanOrEqual(2);
      }
      expect(internals(env.gateway).lastStatus.size).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  test('keeps completed task retention and tracked statuses bounded across repeated cycles', async () => {
    const maxCompleted = 3;
    const ttlMs = 1000;
    const maxEventBuffers = 2;
    let providerCalls = 0;
    const env = await setupEnvironment({
      client: {
        async generate() {
          providerCalls += 1;
          return response('retained');
        },
      },
      maxEventBuffers,
      queueConcurrency: 1,
      retention: { maxCompleted, ttlMs },
    });
    try {
      const submitAndComplete = async (key: string): Promise<string> => {
        const submitted = await env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: key,
            messages: [{ role: 'user', content: key }],
          }),
        );
        await waitFor(
          () => env.taskStore.get(submitted.taskId)?.status === 'succeeded',
          `task ${key} completion`,
        );
        await waitFor(
          () => internals(env.gateway).lastStatus.size === 0,
          `task ${key} status retirement`,
        );
        return submitted.taskId;
      };
      const allIds: string[] = [];
      for (let cycle = 0; cycle < 3; cycle += 1) {
        for (let index = 0; index < maxCompleted + 2; index += 1) {
          const key = `cycle-${cycle}-task-${index}`;
          allIds.push(await submitAndComplete(key));
          expect(env.taskStore.recordCount).toBeLessThanOrEqual(maxCompleted);
          expect(internals(env.gateway).lastStatus.size).toBe(0);
          expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
          expect(internals(env.gateway).eventBuffers.size).toBeLessThanOrEqual(maxEventBuffers);
          expect(env.gateway.queue.stats).toMatchObject({
            queued: 0,
            active: 0,
            awaitingPermission: 0,
            retryTimers: 0,
            delayed: 0,
            pendingTransitions: 0,
            storagePaused: false,
          });
          expect(env.gateway.getRecoveryStatus().state).toBe('ready');
          expect(providerCalls).toBe(allIds.length);
        }

        const retainedIds = env.taskStore.list().map((record) => record.id);
        expect(retainedIds).toHaveLength(maxCompleted);
        for (const id of retainedIds) {
          expect(internals(env.gateway).lastStatus.has(id)).toBe(false);
          expect((await env.gateway.getTask('caller', id)).status).toBe('succeeded');
        }
        const evicted = allIds.filter((id) => !retainedIds.includes(id));
        expect(evicted.length).toBeGreaterThanOrEqual(cycle * (maxCompleted + 2) + 2);
        for (const id of evicted) {
          expect(env.taskStore.get(id)).toBeUndefined();
          await expect(env.gateway.getTask('caller', id)).rejects.toMatchObject({
            code: 'not_found',
          });
          let thrown: unknown;
          try {
            env.gateway.taskEvents(id, 'caller');
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toMatchObject({ code: 'not_found' });
          expect(internals(env.gateway).lastStatus.has(id)).toBe(false);
        }

        const latestKey = `cycle-${cycle}-task-${maxCompleted + 1}`;
        const replay = await env.gateway.submitTask(
          'caller',
          submitRequest({
            idempotencyKey: latestKey,
            messages: [{ role: 'user', content: latestKey }],
          }),
        );
        expect(replay).toMatchObject({ deduplicated: true });
        expect(retainedIds).toContain(replay.taskId);
        expect(providerCalls).toBe(allIds.length);
      }

      for (let cycle = 0; cycle < 2; cycle += 1) {
        env.clock.now += ttlMs + 1;
        const before = env.taskStore.list().map((record) => record.id);
        const id = await submitAndComplete(`ttl-task-${cycle}`);
        expect(env.taskStore.recordCount).toBe(1);
        expect(env.taskStore.get(id)?.status).toBe('succeeded');
        for (const evictedId of before) {
          expect(evictedId).not.toBe(id);
          expect(env.taskStore.get(evictedId)).toBeUndefined();
          await expect(env.gateway.getTask('caller', evictedId)).rejects.toMatchObject({
            code: 'not_found',
          });
        }
        expect(internals(env.gateway).lastStatus.size).toBe(0);
        expect(internals(env.gateway).eventSubscriptions.size).toBe(0);
        expect(internals(env.gateway).eventBuffers.size).toBeLessThanOrEqual(maxEventBuffers);
        expect(env.gateway.queue.stats).toMatchObject({
          queued: 0,
          active: 0,
          retryTimers: 0,
          delayed: 0,
          pendingTransitions: 0,
        });
      }
      expect(providerCalls).toBe(allIds.length + 2);
    } finally {
      await env.cleanup();
    }
  });
});
