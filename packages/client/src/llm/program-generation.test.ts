import { describe, expect, test, vi } from 'vitest';
import type { ProgramDiff, ProgramDocument } from '@ophinion/program';
import type {
  ProgramGenerationListResult,
  ProgramGenerationRecord,
  ProgramGenerationRequest,
} from '@ophinion/protocol/program';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import {
  LLM_SETTINGS_ACTIONS,
  LlmSettingsError,
  ProgramGenerationTimeoutError,
  SyncRpcError,
  createLlmSettingsClient,
  runProgramGeneration,
  type ProgramGenerationClient,
} from './index.js';

const now = '2026-12-26T12:00:00.000Z';
const earlier = '2026-12-26T11:55:00.000Z';
const digest = 'b'.repeat(64);

const document: ProgramDocument = {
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

const diff: ProgramDiff = {
  concepts: [
    {
      id: 'javascript-scope',
      status: 'created',
      fields: {},
      prerequisites: { added: [], removed: [] },
    },
  ],
  created: ['javascript-scope'],
  updated: [],
  unchanged: [],
  prerequisitesChanged: [],
  summary: { created: 1, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
};

function record(overrides: Partial<ProgramGenerationRecord> = {}): ProgramGenerationRecord {
  return {
    id: 'generation-1',
    source: { kind: 'chat', chatSessionId: 'session-1', title: 'Interview prep' },
    instruction: 'Focus on practical examples',
    status: 'ready',
    attempts: 1,
    maxAttempts: 2,
    document,
    digest,
    diff,
    taskId: 'task-1',
    createdAt: earlier,
    updatedAt: now,
    finishedAt: now,
    ...overrides,
  };
}

function resolveRequest(host: FakeHost, action: string, result: unknown): void {
  const request = host.requests.at(-1)!;
  expect(request.message.action).toBe(action);
  request.resolve({
    requestId: request.message.requestId,
    action,
    result,
    error: null,
  });
}

const validRequest: ProgramGenerationRequest = {
  source: { kind: 'goal', text: 'Prepare for a frontend interview' },
  instruction: 'Start with JavaScript fundamentals',
  route: { configId: 'cfg-1', model: 'openai/gpt-4o', reasoningLevel: 'high' },
  idempotencyKey: 'generation-key-1',
  budget: { maxWallMs: 60_000, maxOutputTokens: 4000, maxCostUsd: 0.5 },
  deadlineAt: '2030-01-01T00:00:00.000Z',
};

describe('program generation client settings actions', () => {
  test('exposes all program generation action names', () => {
    for (const action of [
      'submitProgramGeneration',
      'getProgramGeneration',
      'listProgramGenerations',
      'cancelProgramGeneration',
      'applyProgramGeneration',
      'rejectProgramGeneration',
    ] as const) {
      expect(LLM_SETTINGS_ACTIONS).toContain(action);
    }
  });

  test('submits each source form with exact wire args and parses the record', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });

    const requests: ProgramGenerationRequest[] = [
      validRequest,
      {
        source: { kind: 'material', title: 'Course notes', text: 'Pasted material\nwith lines' },
        idempotencyKey: 'key-material',
      },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        instruction: 'Use recent chat context',
        idempotencyKey: 'key-chat',
      },
    ];
    for (const request of requests) {
      const promise = client.submitProgramGeneration(request);
      const message = host.requests.at(-1)?.message;
      expect(message?.action).toBe('submitProgramGeneration');
      expect(message?.args).toEqual(request);
      const resolved = record({ source: { kind: request.source.kind } });
      resolveRequest(host, 'submitProgramGeneration', resolved);
      await expect(promise).resolves.toEqual(resolved);
    }
  });

  test('rejects malformed submit requests before sending anything', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    const invalidRequests: unknown[] = [
      { source: { kind: 'goal', text: '   ' }, idempotencyKey: 'key-1' },
      { source: { kind: 'goal', text: 'x'.repeat(8001) }, idempotencyKey: 'key-1' },
      {
        source: { kind: 'material', text: 'x'.repeat(24_001) },
        idempotencyKey: 'key-1',
      },
      { source: { kind: 'material', title: '   ', text: 'x' }, idempotencyKey: 'key-1' },
      { source: { kind: 'goal', text: 'x', kindExtra: true }, idempotencyKey: 'key-1' },
      { source: { kind: 'chat', sessionId: 'bad\nid' }, idempotencyKey: 'key-1' },
      { source: { kind: 'chat', sessionId: 'session-1' } },
      { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: '' },
      { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'key-1', extra: true },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        idempotencyKey: 'key-1',
        instruction: '   ',
      },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        idempotencyKey: 'key-1',
        instruction: 'i'.repeat(4001),
      },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        idempotencyKey: 'key-1',
        deadlineAt: 'not-a-date',
      },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        idempotencyKey: 'key-1',
        route: { configId: '', model: 'm' },
      },
      {
        source: { kind: 'chat', sessionId: 'session-1' },
        idempotencyKey: 'key-1',
        budget: { maxWallMs: 0 },
      },
    ];
    for (const candidate of invalidRequests) {
      const promise = client.submitProgramGeneration(candidate as ProgramGenerationRequest);
      await expect(promise).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    expect(host.requests).toHaveLength(before);
  });

  test('sends generation id args and parses every single-record action', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });
    const actions = [
      ['getProgramGeneration', 'getProgramGeneration'],
      ['cancelProgramGeneration', 'cancelProgramGeneration'],
      ['applyProgramGeneration', 'applyProgramGeneration'],
      ['rejectProgramGeneration', 'rejectProgramGeneration'],
    ] as const;
    for (const [method, action] of actions) {
      const promise = client[method]('generation-1');
      const message = host.requests.at(-1)?.message;
      expect(message?.action).toBe(action);
      expect(message?.args).toEqual({ generationId: 'generation-1' });
      resolveRequest(host, action, record({ status: 'running' }));
      await expect(promise).resolves.toEqual(record({ status: 'running' }));
    }
  });

  test('rejects invalid generation ids before sending', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    for (const method of [
      'getProgramGeneration',
      'cancelProgramGeneration',
      'applyProgramGeneration',
      'rejectProgramGeneration',
    ] as const) {
      for (const id of ['', '   ', 'bad\nid', 'g'.repeat(129)]) {
        await expect(client[method](id)).rejects.toMatchObject({
          envelope: { code: 'invalid_request' },
        });
      }
    }
    expect(host.requests).toHaveLength(before);
  });

  test('lists generations with optional bounded limit and parses the result', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });

    const unlisted = client.listProgramGenerations();
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: 'cmd-1',
      action: 'listProgramGenerations',
      args: {},
    });
    const firstResult: ProgramGenerationListResult = { generations: [record()] };
    resolveRequest(host, 'listProgramGenerations', firstResult);
    await expect(unlisted).resolves.toEqual(firstResult);

    const limited = client.listProgramGenerations(50);
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: 'cmd-1',
      action: 'listProgramGenerations',
      args: { limit: 50 },
    });
    resolveRequest(host, 'listProgramGenerations', { generations: [] });
    await expect(limited).resolves.toEqual({ generations: [] });

    const before = host.requests.length;
    for (const limit of [0, 51, 1.5, Number.NaN]) {
      await expect(client.listProgramGenerations(limit)).rejects.toMatchObject({
        envelope: { code: 'invalid_request' },
      });
    }
    expect(host.requests).toHaveLength(before);
  });

  test('parses optional fields without injecting absent keys', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });
    const minimal: ProgramGenerationRecord = {
      id: 'generation-2',
      source: { kind: 'goal' },
      status: 'queued',
      attempts: 0,
      maxAttempts: 2,
      createdAt: earlier,
      updatedAt: earlier,
    };
    const promise = client.getProgramGeneration('generation-2');
    resolveRequest(host, 'getProgramGeneration', minimal);
    const parsed = await promise;
    expect(parsed).toEqual(minimal);
    expect(parsed).not.toHaveProperty('instruction');
    expect(parsed).not.toHaveProperty('document');
    expect(parsed).not.toHaveProperty('error');
    expect(parsed).not.toHaveProperty('appliedAt');
  });

  test('rejects malformed single-record and list responses as internal errors', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });

    const malformedRecords: unknown[] = [
      { ...record(), callerId: 'local' },
      { ...record(), status: 'pending' },
      { ...record(), document: { ...document, mastery: 1 } },
      { ...record(), attempts: 3 },
      { ...record(), createdAt: 'bad-date' },
      { ...record(), digest: 'short' },
      { ...record(), diff: { ...diff, extra: true } },
      { ...record(), source: { kind: 'chat', sessionId: 'bad\nid' } },
      {},
    ];
    for (const malformed of malformedRecords) {
      const promise = client.getProgramGeneration('generation-1');
      resolveRequest(host, 'getProgramGeneration', malformed);
      await expect(promise).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }

    for (const malformed of [
      { generations: [record()], extra: true },
      { generations: [{ ...record(), status: 'bogus' }] },
      { generations: 'not-an-array' },
      {},
    ]) {
      const promise = client.listProgramGenerations();
      resolveRequest(host, 'listProgramGenerations', malformed);
      await expect(promise).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }

    for (const method of [
      'cancelProgramGeneration',
      'applyProgramGeneration',
      'rejectProgramGeneration',
    ] as const) {
      const promise = client[method]('generation-1');
      resolveRequest(host, method, { ...record(), extra: true });
      await expect(promise).rejects.toMatchObject({
        envelope: { code: 'internal' },
      });
    }
  });
});

function pollRecord(status: ProgramGenerationRecord['status']): ProgramGenerationRecord {
  return {
    id: 'generation-1',
    source: { kind: 'chat', chatSessionId: 'session-1' },
    status,
    attempts: status === 'queued' ? 0 : 1,
    maxAttempts: 2,
    createdAt: earlier,
    updatedAt: now,
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async (turns = 12): Promise<void> => {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
};

describe('program generation polling helper', () => {
  test('submits, polls queued to running to ready and reports callbacks', async () => {
    const request: ProgramGenerationRequest = {
      source: { kind: 'chat', sessionId: 'session-1' },
      instruction: 'Focus on fundamentals',
      route: { configId: 'cfg-1', model: 'openai/gpt-4o' },
      idempotencyKey: 'chat-key-1',
      deadlineAt: '2030-01-01T00:00:00.000Z',
    };
    let clock = Date.parse('2026-12-26T12:00:00.000Z');
    const client: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
      getProgramGeneration: vi
        .fn()
        .mockResolvedValueOnce(pollRecord('running'))
        .mockResolvedValueOnce(record({ status: 'ready' })),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    const submitted: string[] = [];
    const statuses: string[] = [];
    const delays: number[] = [];
    const result = await runProgramGeneration(client, request, {
      now: () => clock,
      sleep: async (ms) => {
        delays.push(ms);
        clock += ms;
      },
      backoff: { initialMs: 10, maxMs: 25, factor: 2 },
      onSubmitted: (item) => submitted.push(item.status),
      onStatus: (item) => statuses.push(item.status),
    });
    expect(client.submitProgramGeneration).toHaveBeenCalledExactlyOnceWith(request);
    expect(client.getProgramGeneration).toHaveBeenCalledTimes(2);
    expect(client.getProgramGeneration).toHaveBeenNthCalledWith(1, 'generation-1');
    expect(result.status).toBe('ready');
    expect(result.diff?.summary).toEqual({
      created: 1,
      updated: 0,
      unchanged: 0,
      prerequisitesChanged: 0,
    });
    expect(submitted).toEqual(['queued']);
    expect(statuses).toEqual(['running', 'ready']);
    expect(delays).toEqual([10]);
  });

  test.each(['failed', 'cancelled', 'applied', 'rejected'] as const)(
    'returns terminal %s records without polling or cancelling again',
    async (status) => {
      const client: ProgramGenerationClient = {
        submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
        getProgramGeneration: vi.fn(async () => pollRecord(status)),
        cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
      };
      const statuses: string[] = [];
      const result = await runProgramGeneration(
        client,
        { source: { kind: 'goal', text: 'Learn' }, idempotencyKey: 'key-1' },
        {
          now: () => Date.parse('2026-12-26T12:00:00.000Z'),
          sleep: async () => undefined,
          onStatus: (item) => statuses.push(item.status),
        },
      );
      expect(result.status).toBe(status);
      expect(client.getProgramGeneration).toHaveBeenCalledTimes(1);
      expect(client.cancelProgramGeneration).not.toHaveBeenCalled();
      expect(statuses).toEqual([status]);
    },
  );

  test('abort during polling cancels once and rejects with the signal reason', async () => {
    const controller = new AbortController();
    const client: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('running')),
      getProgramGeneration: vi.fn(async () => pollRecord('running')),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    const stopped = new Error('Stopped by the learner');
    const pending = runProgramGeneration(
      client,
      { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'key-1' },
      {
        signal: controller.signal,
        now: () => Date.parse('2026-12-26T12:00:00.000Z'),
        sleep: async () => {
          controller.abort(stopped);
        },
        backoff: { initialMs: 1, maxMs: 2 },
      },
    );
    await expect(pending).rejects.toBe(stopped);
    expect(client.cancelProgramGeneration).toHaveBeenCalledExactlyOnceWith('generation-1');
    expect(client.getProgramGeneration).toHaveBeenCalledTimes(1);
    await runProgramGeneration(
      {
        ...client,
        submitProgramGeneration: vi.fn(async () => pollRecord('running')),
        getProgramGeneration: vi.fn(async () => pollRecord('running')),
        cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
      },
      { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'key-2' },
      {
        signal: (() => {
          const next = new AbortController();
          next.abort();
          return next.signal;
        })(),
      },
    ).catch(() => undefined);
    expect(client.getProgramGeneration).toHaveBeenCalledTimes(1);
  });

  test('abort before submit resolves cancels the late accepted id and stops polling', async () => {
    const controller = new AbortController();
    const submit = deferred<ProgramGenerationRecord>();
    const client: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(() => submit.promise),
      getProgramGeneration: vi.fn(async () => pollRecord('ready')),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    const pending = runProgramGeneration(
      client,
      { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'key-1' },
      { signal: controller.signal, now: () => Date.parse('2026-12-26T12:00:00.000Z') },
    );
    await flush();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(Error);
    submit.resolve(pollRecord('queued'));
    await flush();
    expect(client.cancelProgramGeneration).toHaveBeenCalledExactlyOnceWith('generation-1');
    expect(client.getProgramGeneration).not.toHaveBeenCalled();
  });

  test('deadline exceeded cancels and rejects with a safe timeout error', async () => {
    let clock = Date.parse('2026-12-26T12:00:00.000Z');
    const deadlineAt = new Date(clock + 15).toISOString();
    const client: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
      getProgramGeneration: vi.fn(async () => pollRecord('running')),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    const pending = runProgramGeneration(
      client,
      {
        source: { kind: 'goal', text: 'Learn' },
        idempotencyKey: 'key-1',
        deadlineAt,
      },
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        backoff: { initialMs: 10, maxMs: 20 },
      },
    );
    await expect(pending).rejects.toMatchObject({
      name: 'ProgramGenerationTimeoutError',
      code: 'llm_timeout',
      message: 'Program generation timed out.',
    });
    await expect(pending).rejects.toBeInstanceOf(ProgramGenerationTimeoutError);
    expect(client.cancelProgramGeneration).toHaveBeenCalledExactlyOnceWith('generation-1');
  });

  test('propagates transport and malformed response failures without cancelling', async () => {
    const transport = new SyncRpcError({
      code: 'unavailable',
      message: 'offline',
      retryable: true,
    });
    const transportClient: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
      getProgramGeneration: vi.fn(async () => {
        throw transport;
      }),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    await expect(
      runProgramGeneration(
        transportClient,
        { source: { kind: 'goal', text: 'Learn' }, idempotencyKey: 'key-1' },
        { now: () => Date.parse('2026-12-26T12:00:00.000Z') },
      ),
    ).rejects.toBe(transport);
    expect(transportClient.cancelProgramGeneration).not.toHaveBeenCalled();

    const malformedClient: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
      getProgramGeneration: vi.fn(async () => ({ id: 'generation-1' }) as ProgramGenerationRecord),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    await expect(
      runProgramGeneration(
        malformedClient,
        { source: { kind: 'goal', text: 'Learn' }, idempotencyKey: 'key-1' },
        { now: () => Date.parse('2026-12-26T12:00:00.000Z') },
      ),
    ).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const submitFailure = new LlmSettingsError({
      code: 'llm_auth_failed',
      message: 'Provider failed',
      retryable: false,
    });
    const submitClient: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => {
        throw submitFailure;
      }),
      getProgramGeneration: vi.fn(async () => pollRecord('ready')),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    await expect(
      runProgramGeneration(
        submitClient,
        { source: { kind: 'goal', text: 'Learn' }, idempotencyKey: 'key-1' },
        { now: () => Date.parse('2026-12-26T12:00:00.000Z') },
      ),
    ).rejects.toBe(submitFailure);
  });

  test('bounds exponential backoff at the configured maximum', async () => {
    const delays: number[] = [];
    let polls = 0;
    const client: ProgramGenerationClient = {
      submitProgramGeneration: vi.fn(async () => pollRecord('queued')),
      getProgramGeneration: vi.fn(async () => {
        polls += 1;
        return polls >= 6 ? pollRecord('ready') : pollRecord('running');
      }),
      cancelProgramGeneration: vi.fn(async () => pollRecord('cancelled')),
    };
    const result = await runProgramGeneration(
      client,
      { source: { kind: 'goal', text: 'Learn' }, idempotencyKey: 'key-1' },
      {
        now: () => Date.parse('2026-12-26T12:00:00.000Z'),
        sleep: async (ms) => {
          delays.push(ms);
        },
        backoff: { initialMs: 150, maxMs: 1_000, factor: 2 },
      },
    );
    expect(result.status).toBe('ready');
    expect(delays).toEqual([150, 300, 600, 1_000, 1_000]);
  });
});
