import { afterEach, describe, expect, test, vi } from 'vitest';
import type { TaskRecord, TaskSubmitRequest } from '@ophinion/protocol/llm';
import { FakeHost, type PendingRequest } from '../sync/test-utils/fake-host.js';
import {
  LLM_ROUTE_ID_MAX_LENGTH,
  LlmSettingsError,
  createLlmSettingsClient,
  decodeLlmRouteId,
  encodeLlmRouteId,
  runLlmTask,
  waitForLlmTask,
  type LlmTaskClient,
} from './index.js';

const BASE_TIME = Date.parse('2026-12-25T00:00:00.000Z');
const CREATED = '2026-12-25T00:00:00.000Z';
const DEADLINE = '2026-12-25T00:05:00.000Z';

afterEach(() => {
  vi.useRealTimers();
});

const flush = async (turns = 16): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

function taskRecord(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    callerId: 'local',
    idempotencyKey: `key-${id}`,
    payloadHash: 'hash',
    purpose: 'chat',
    request: {
      purpose: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxWallMs: 60_000 },
      deadlineAt: DEADLINE,
      route: { configId: 'cfg-1', model: 'openai/gpt-4o' },
    },
    routeSnapshot: {
      configId: 'cfg-1',
      providerType: 'omp',
      model: 'openai/gpt-4o',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: DEADLINE,
    status: 'running',
    attempts: 1,
    createdAt: CREATED,
    startedAt: CREATED,
    finishedAt: null,
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
    ...overrides,
  };
}

function succeededTask(id = 'task-1', text = 'Hello from the model'): TaskRecord {
  return taskRecord(id, {
    status: 'succeeded',
    finishedAt: '2026-12-25T00:00:01.000Z',
    result: {
      text,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, costUsd: 0, costKnown: true },
    },
  });
}

function pendingAction(host: FakeHost, action: string): PendingRequest {
  const request = host.requests.find((entry) => entry.message.action === action && !entry.settled);
  if (!request) throw new Error(`No pending ${action} request`);
  return request;
}

function resolveAction(host: FakeHost, action: string, result: unknown): void {
  const request = pendingAction(host, action);
  request.resolve({
    requestId: request.message.requestId,
    action,
    result,
    error: null,
  });
}

const submitRequest: TaskSubmitRequest = {
  idempotencyKey: 'chat-session-1-turn-1',
  purpose: 'chat',
  messages: [{ role: 'user', content: 'Explain retrieval practice' }],
  budget: { maxWallMs: 60_000 },
  deadlineAt: DEADLINE,
  route: { configId: 'cfg-1', model: 'openai/gpt-4o' },
};

function createClient(host: FakeHost) {
  return createLlmSettingsClient(host, {
    requestIdFactory: () => `req-${host.requests.length + 1}`,
  });
}

describe('route id encoding', () => {
  test('round-trips config ids and model ids containing slashes and reserved characters', () => {
    const cases: Array<[string, string]> = [
      ['cfg-1', 'openai/gpt-4o'],
      ['cfg-1', 'org/team/model:latest'],
      ['cfg/with slash?x=1#frag', 'model%2Fname/x y'],
      ['provider+1', 'a/b/c/'],
      ['provider-1', 'openai/gpt-4o'],
    ];
    const encoded = cases.map(([configId, model]) => encodeLlmRouteId(configId, model));
    expect(new Set(encoded).size).toBe(cases.length);
    cases.forEach(([configId, model], index) => {
      expect(encoded[index]).toBeDefined();
      expect(decodeLlmRouteId(encoded[index]!)).toEqual({ configId, model });
    });
    expect(encodeLlmRouteId('cfg-1', 'openai/gpt-4o')).toBe('cfg-1/openai/gpt-4o');
    expect(decodeLlmRouteId('cfg-1/openai/gpt-4o')).toEqual({
      configId: 'cfg-1',
      model: 'openai/gpt-4o',
    });
  });

  test('keeps encoded ids bounded and rejects malformed values', () => {
    const maxConfig = 'p'.repeat(128);
    const maxModel = 'm'.repeat(200);
    const encoded = encodeLlmRouteId(maxConfig, maxModel);
    expect(encoded.length).toBeLessThanOrEqual(LLM_ROUTE_ID_MAX_LENGTH);
    expect(decodeLlmRouteId(encoded)).toEqual({ configId: maxConfig, model: maxModel });

    const specialConfig = '%'.repeat(128);
    expect(decodeLlmRouteId(encodeLlmRouteId(specialConfig, maxModel))).toEqual({
      configId: specialConfig,
      model: maxModel,
    });

    expect(() => encodeLlmRouteId('', 'model')).toThrow(LlmSettingsError);
    expect(() => encodeLlmRouteId('   ', 'model')).toThrow(LlmSettingsError);
    expect(() => encodeLlmRouteId('c'.repeat(129), 'model')).toThrow(LlmSettingsError);
    expect(() => encodeLlmRouteId('cfg-1', '')).toThrow(LlmSettingsError);
    expect(() => encodeLlmRouteId('cfg-1', '  ')).toThrow(LlmSettingsError);
    expect(() => encodeLlmRouteId('cfg-1', 'm'.repeat(201))).toThrow(LlmSettingsError);

    for (const malformed of [
      '',
      'no-separator',
      '/model',
      'cfg-1/',
      '%ZZ/model',
      '%41/model',
      `${'x'.repeat(LLM_ROUTE_ID_MAX_LENGTH + 1)}`,
    ]) {
      expect(() => decodeLlmRouteId(malformed)).toThrow(LlmSettingsError);
    }
  });
});

describe('task polling and cancellation', () => {
  test('polls with bounded backoff until succeeded and stops on terminal status', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const promise = waitForLlmTask(client, 'task-1', {
      backoff: { initialMs: 10, maxMs: 20, factor: 2 },
    });

    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.message).toEqual({
      type: 'llm.settings.request',
      requestId: 'req-1',
      action: 'getTask',
      args: { taskId: 'task-1' },
    });
    resolveAction(host, 'getTask', { task: taskRecord('task-1', { status: 'queued' }) });
    await flush();
    expect(host.requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(9);
    expect(host.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.requests).toHaveLength(2);
    resolveAction(host, 'getTask', {
      task: taskRecord('task-1', { status: 'awaiting_permission' }),
    });
    await flush();

    await vi.advanceTimersByTimeAsync(19);
    expect(host.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.requests).toHaveLength(3);
    resolveAction(host, 'getTask', { task: succeededTask() });

    await expect(promise).resolves.toMatchObject({
      id: 'task-1',
      status: 'succeeded',
      result: { text: 'Hello from the model' },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.requests).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('abort during a pending poll cancels once and ignores late results', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const controller = new AbortController();
    const promise = waitForLlmTask(client, 'task-1', {
      signal: controller.signal,
      backoff: { initialMs: 10, maxMs: 20 },
    });
    expect(host.requests).toHaveLength(1);

    controller.abort();
    await expect(promise).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'llm_cancelled', message: 'The task was cancelled.', retryable: false },
    });
    expect(host.requests.map((entry) => entry.message.action)).toEqual(['getTask', 'cancelTask']);
    expect(host.requests[1]?.message.args).toEqual({ taskId: 'task-1' });

    resolveAction(host, 'getTask', { task: succeededTask() });
    resolveAction(host, 'cancelTask', { taskId: 'task-1', status: 'cancelled', cancelled: true });
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.requests).toHaveLength(2);
  });

  test('abort during the wait delay cancels through cancelTask and sends no next poll', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const controller = new AbortController();
    const promise = waitForLlmTask(client, 'task-1', {
      signal: controller.signal,
      backoff: { initialMs: 100, maxMs: 100 },
    });
    resolveAction(host, 'getTask', { task: taskRecord('task-1', { status: 'running' }) });
    await flush();
    expect(host.requests).toHaveLength(1);

    controller.abort();
    await expect(promise).rejects.toMatchObject({
      envelope: { code: 'llm_cancelled' },
    });
    expect(host.requests.map((entry) => entry.message.action)).toEqual(['getTask', 'cancelTask']);
    resolveAction(host, 'cancelTask', { taskId: 'task-1', status: 'cancelled', cancelled: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.requests).toHaveLength(2);
  });

  test('times out at the local deadline and at the task record deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const localOutcome = waitForLlmTask(client, 'task-1', {
      deadlineAt: new Date(BASE_TIME + 50).toISOString(),
    }).then(
      () => new Error('expected timeout'),
      (error: unknown) => error,
    );
    resolveAction(host, 'getTask', { task: taskRecord('task-1') });
    await flush();
    await vi.advanceTimersByTimeAsync(50);
    expect(await localOutcome).toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'llm_timeout', message: 'The task timed out.', retryable: false },
    });
    expect(host.requests).toHaveLength(1);

    const expiredHost = new FakeHost();
    const expiredClient = createClient(expiredHost);
    await expect(
      waitForLlmTask(expiredClient, 'task-1', { deadlineAt: CREATED }),
    ).rejects.toMatchObject({ envelope: { code: 'llm_timeout' } });
    expect(expiredHost.requests).toHaveLength(0);

    const recordDeadline = taskRecord('task-2', {
      deadlineAt: new Date(BASE_TIME + 30).toISOString(),
    });
    const recordHost = new FakeHost();
    const recordClient = createClient(recordHost);
    const recordOutcome = waitForLlmTask(recordClient, 'task-2').then(
      () => new Error('expected timeout'),
      (error: unknown) => error,
    );
    resolveAction(recordHost, 'getTask', { task: recordDeadline });
    await flush();
    await vi.advanceTimersByTimeAsync(30);
    expect(await recordOutcome).toMatchObject({ envelope: { code: 'llm_timeout' } });
    expect(recordHost.requests).toHaveLength(1);

    await expect(
      waitForLlmTask(client, 'task-1', { deadlineAt: 'not-a-timestamp' }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
  });

  test('surfaces safe timeout, budget and cancelled envelopes from terminal records', async () => {
    const cases: Array<{ record: TaskRecord; code: string; message: string }> = [
      {
        record: taskRecord('task-1', {
          status: 'failed',
          error: {
            code: 'llm_timeout',
            message: 'Task wall-clock deadline exceeded',
            retryable: false,
          },
        }),
        code: 'llm_timeout',
        message: 'Task wall-clock deadline exceeded',
      },
      {
        record: taskRecord('task-1', {
          status: 'failed',
          error: {
            code: 'llm_budget_exhausted',
            message: 'Task budget was exhausted',
            retryable: false,
          },
        }),
        code: 'llm_budget_exhausted',
        message: 'Task budget was exhausted',
      },
      {
        record: taskRecord('task-1', {
          status: 'cancelled',
          error: { code: 'llm_cancelled', message: 'Task was cancelled', retryable: false },
        }),
        code: 'llm_cancelled',
        message: 'Task was cancelled',
      },
      {
        record: taskRecord('task-1', { status: 'cancelled', error: null }),
        code: 'llm_cancelled',
        message: 'The task was cancelled.',
      },
    ];
    for (const entry of cases) {
      const host = new FakeHost();
      const client = createClient(host);
      const promise = waitForLlmTask(client, 'task-1', {
        backoff: { initialMs: 10, maxMs: 20 },
      });
      resolveAction(host, 'getTask', { task: entry.record });
      await expect(promise).rejects.toMatchObject({
        name: 'LlmSettingsError',
        envelope: { code: entry.code, message: entry.message },
      });
      expect(host.requests).toHaveLength(1);
    }
  });

  test('rejects malformed submit, get, cancel and polled task responses structurally', async () => {
    const host = new FakeHost();
    const client = createClient(host);

    const badSubmit = client.submitTask(submitRequest);
    resolveAction(host, 'submitTask', { taskId: 'task-1', status: 'queued' });
    await expect(badSubmit).rejects.toMatchObject({
      name: 'LlmSettingsError',
      envelope: { code: 'internal' },
    });

    const badStatus = client.submitTask(submitRequest);
    resolveAction(host, 'submitTask', {
      taskId: 'task-1',
      status: 'paused',
      deduplicated: false,
    });
    await expect(badStatus).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const badGet = client.getTask('task-1');
    resolveAction(host, 'getTask', { task: { id: 'task-1' } });
    await expect(badGet).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const badCancel = client.cancelTask('task-1');
    resolveAction(host, 'cancelTask', { taskId: 'task-1', cancelled: true });
    await expect(badCancel).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const badError = waitForLlmTask(client, 'task-1', {
      backoff: { initialMs: 10, maxMs: 20 },
    });
    resolveAction(host, 'getTask', {
      task: taskRecord('task-1', {
        status: 'failed',
        error: {
          code: 'not_a_code',
          message: 'bad',
          retryable: false,
        } as never,
      }),
    });
    await expect(badError).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const missingResult = waitForLlmTask(client, 'task-1', {
      backoff: { initialMs: 10, maxMs: 20 },
    });
    resolveAction(host, 'getTask', {
      task: taskRecord('task-1', { status: 'succeeded', result: null }),
    });
    await expect(missingResult).rejects.toMatchObject({
      envelope: { code: 'internal', message: 'The task succeeded without a result.' },
    });

    const malformedClient: LlmTaskClient = {
      getTask: () => Promise.resolve({ task: { id: 'task-1' } as never }),
      cancelTask: () => Promise.resolve({ taskId: 'task-1', status: 'cancelled', cancelled: true }),
    };
    await expect(waitForLlmTask(malformedClient, 'task-1')).rejects.toMatchObject({
      envelope: { code: 'internal' },
    });
  });
});

describe('runLlmTask', () => {
  test('submits the request directly and returns the terminal task and result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const promise = runLlmTask(client, submitRequest, {
      backoff: { initialMs: 10, maxMs: 20 },
    });

    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.message).toEqual({
      type: 'llm.settings.request',
      requestId: 'req-1',
      action: 'submitTask',
      args: submitRequest,
    });
    resolveAction(host, 'submitTask', {
      taskId: 'task-1',
      status: 'queued',
      deduplicated: false,
    });
    await flush();
    expect(host.requests).toHaveLength(2);
    expect(host.requests[1]?.message.action).toBe('getTask');
    resolveAction(host, 'getTask', { task: succeededTask() });

    const outcome = await promise;
    expect(outcome.task).toMatchObject({ id: 'task-1', status: 'succeeded' });
    expect(outcome.result).toEqual({
      text: 'Hello from the model',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, costUsd: 0, costKnown: true },
    });
    expect(host.requests).toHaveLength(2);
  });

  test('abort during submission rejects immediately and cancels a task accepted late', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const controller = new AbortController();
    const promise = runLlmTask(client, submitRequest, { signal: controller.signal });
    expect(host.requests).toHaveLength(1);

    controller.abort();
    await expect(promise).rejects.toMatchObject({ envelope: { code: 'llm_cancelled' } });
    expect(host.requests).toHaveLength(1);

    resolveAction(host, 'submitTask', {
      taskId: 'task-late',
      status: 'queued',
      deduplicated: false,
    });
    await flush();
    expect(host.requests.map((entry) => entry.message.action)).toEqual([
      'submitTask',
      'cancelTask',
    ]);
    expect(host.requests[1]?.message.args).toEqual({ taskId: 'task-late' });
    resolveAction(host, 'cancelTask', {
      taskId: 'task-late',
      status: 'cancelled',
      cancelled: true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.requests).toHaveLength(2);
  });

  test('rejects expired or malformed deadlines and invalid backoff before submitting', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);

    await expect(
      runLlmTask(client, { ...submitRequest, deadlineAt: CREATED }),
    ).rejects.toMatchObject({
      envelope: { code: 'llm_timeout', message: 'The task timed out.', retryable: false },
    });
    await expect(runLlmTask(client, submitRequest, { deadlineAt: CREATED })).rejects.toMatchObject({
      envelope: { code: 'llm_timeout' },
    });
    await expect(
      runLlmTask(client, submitRequest, { deadlineAt: 'not-a-timestamp' }),
    ).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    await expect(
      runLlmTask(client, submitRequest, { backoff: { factor: 0.5 } }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(host.requests).toHaveLength(0);
  });

  test('abort during polling cancels the task and ignores a late success', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = new FakeHost();
    const client = createClient(host);
    const controller = new AbortController();
    const promise = runLlmTask(client, submitRequest, {
      signal: controller.signal,
      backoff: { initialMs: 10, maxMs: 20 },
    });
    resolveAction(host, 'submitTask', {
      taskId: 'task-1',
      status: 'queued',
      deduplicated: false,
    });
    await flush();
    expect(host.requests).toHaveLength(2);

    controller.abort();
    await expect(promise).rejects.toMatchObject({ envelope: { code: 'llm_cancelled' } });
    expect(host.requests.map((entry) => entry.message.action)).toEqual([
      'submitTask',
      'getTask',
      'cancelTask',
    ]);
    resolveAction(host, 'getTask', { task: succeededTask() });
    resolveAction(host, 'cancelTask', { taskId: 'task-1', status: 'cancelled', cancelled: true });
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.requests).toHaveLength(3);
  });
});
