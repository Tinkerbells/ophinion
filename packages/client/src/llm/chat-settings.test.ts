import { describe, expect, test } from 'vitest';
import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_TITLE_MAX_LENGTH,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  type ChatMessage,
  type ChatSessionSummary,
  type TaskRecord,
  type TaskSubmitRequest,
} from '@ophinion/protocol/llm';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import { createLlmSettingsClient, LlmSettingsError } from './index.js';
import {
  parseChatMessage,
  parseChatSessionSummary,
  parseChatTranscriptSnapshot,
  parseTaskCancelRequest,
  parseTaskRecord,
} from './validation.js';

const TIME = '2026-01-01T00:00:00.000Z';
const MODEL_ID = 'cfg-1/openai/gpt-4o';

function summary(overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: 's1',
    title: 'Algebra review',
    modelId: MODEL_ID,
    reasoningLevel: 'high',
    goal: 'Recall algebra',
    contextUsedTokens: 1024,
    createdAt: TIME,
    updatedAt: TIME,
    lastActivityAt: TIME,
    busy: false,
    ...overrides,
  };
}

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    turnId: 't1',
    seq: 1,
    role: 'learner',
    text: 'hi',
    createdAt: TIME,
    ...overrides,
  };
}

function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    callerId: 'local',
    idempotencyKey: 'key-task-1',
    payloadHash: 'hash',
    purpose: 'chat',
    request: { messages: [{ role: 'user', content: 'hi' }] },
    routeSnapshot: {
      configId: 'cfg-1',
      providerType: 'omp',
      model: 'openai/gpt-4o',
      toolPolicy: { preapproved: [], unmatched: 'deny' },
      fallbacks: [],
    },
    budget: { maxWallMs: 10_000 },
    deadlineAt: TIME,
    status: 'succeeded',
    attempts: 1,
    createdAt: TIME,
    finishedAt: TIME,
    result: {
      text: 'answer',
      usage: {
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costUsd: null,
        costKnown: false,
      },
    },
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 1,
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

describe('chat session settings commands', () => {
  test('sends exact wire args for update, fork, delete and explicit chat Stop', async () => {
    const host = new FakeHost();
    let requestCount = 0;
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => {
        requestCount += 1;
        return `cmd-${requestCount}`;
      },
    });

    const update = {
      sessionId: 's1',
      modelId: MODEL_ID,
      reasoningLevel: 'high',
      goal: null,
    } as const;
    const updatePromise = client.updateChatSession(update);
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: 'cmd-1',
      action: 'updateChatSession',
      args: update,
    });
    resolveRequest(host, 'updateChatSession', summary({ goal: undefined }));
    await expect(updatePromise).resolves.toEqual(summary({ goal: undefined }));

    const fork = { sessionId: 's1', messageId: 'm4' };
    const forkPromise = client.forkChatSession(fork);
    expect(host.requests.at(-1)?.message.args).toEqual(fork);
    expect(host.requests.at(-1)?.message.action).toBe('forkChatSession');
    resolveRequest(
      host,
      'forkChatSession',
      summary({ id: 's2', title: 'Branch of Algebra review' }),
    );
    await expect(forkPromise).resolves.toMatchObject({ id: 's2' });

    const deletion = { sessionId: 's1' };
    const deletePromise = client.deleteChatSession(deletion);
    expect(host.requests.at(-1)?.message.args).toEqual(deletion);
    expect(host.requests.at(-1)?.message.action).toBe('deleteChatSession');
    resolveRequest(host, 'deleteChatSession', { sessionId: 's1' });
    await expect(deletePromise).resolves.toEqual({ sessionId: 's1' });

    const normalCancel = client.cancelTask('task-1');
    expect(host.requests.at(-1)?.message.args).toEqual({ taskId: 'task-1' });
    resolveRequest(host, 'cancelTask', {
      taskId: 'task-1',
      status: 'cancelled',
      cancelled: true,
    });
    await normalCancel;

    const explicitStop = client.cancelTask('task-2', true);
    expect(host.requests.at(-1)?.message.args).toEqual({ taskId: 'task-2', chatStop: true });
    resolveRequest(host, 'cancelTask', {
      taskId: 'task-2',
      status: 'cancelled',
      cancelled: true,
    });
    await explicitStop;

    const falseStop = client.cancelTask('task-3', false);
    expect(host.requests.at(-1)?.message.args).toEqual({ taskId: 'task-3' });
    resolveRequest(host, 'cancelTask', {
      taskId: 'task-3',
      status: 'cancelled',
      cancelled: true,
    });
    await falseStop;
  });

  test('rejects malformed chat commands and results without sending invalid args', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    for (const run of [
      () =>
        client.updateChatSession({
          sessionId: 's1',
          modelId: MODEL_ID,
          extra: true,
        } as never),
      () => client.updateChatSession({ sessionId: 's1', modelId: MODEL_ID, goal: '   ' }),
      () => client.updateChatSession({ sessionId: 's1', modelId: 'not-a-route' }),
      () => client.updateChatSession({ sessionId: '', modelId: MODEL_ID }),
      () => client.forkChatSession({ sessionId: 's1', messageId: '' }),
      () => client.forkChatSession({ sessionId: 's1', messageId: 'm1', extra: 1 } as never),
      () => client.deleteChatSession({ sessionId: '  ' }),
      () => client.cancelTask('task-1', 'yes' as never),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(run()).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    expect(host.requests).toHaveLength(before);

    const updatePromise = client.updateChatSession({ sessionId: 's1', modelId: MODEL_ID });
    resolveRequest(host, 'updateChatSession', { ...summary(), extra: true });
    await expect(updatePromise).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const forkPromise = client.forkChatSession({ sessionId: 's1', messageId: 'm1' });
    resolveRequest(host, 'forkChatSession', { ...summary(), lastActivityAt: 'not-a-date' });
    await expect(forkPromise).rejects.toMatchObject({ envelope: { code: 'internal' } });

    const deletePromise = client.deleteChatSession({ sessionId: 's1' });
    resolveRequest(host, 'deleteChatSession', {});
    await expect(deletePromise).rejects.toMatchObject({ envelope: { code: 'internal' } });
  });
});

describe('chat task metadata and shared chat validation', () => {
  test('preserves chat turn metadata and route reasoning level through submit and task parsing', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host, { requestIdFactory: () => 'cmd-1' });
    const chat = {
      sessionId: 's1',
      turnId: 't1',
      learnerMessageId: 'm1',
      assistantMessageId: 'm2',
      modelId: MODEL_ID,
      create: true,
      goal: 'Recall algebra',
    };
    const request: TaskSubmitRequest = {
      idempotencyKey: 'key-chat-1',
      purpose: 'chat',
      messages: [{ role: 'user', content: 'Explain vectors' }],
      budget: { maxWallMs: 10_000 },
      deadlineAt: TIME,
      route: { configId: 'cfg-1', model: 'openai/gpt-4o', reasoningLevel: 'high' },
      chat,
    };
    const submitted = client.submitTask(request);
    expect(host.requests.at(-1)?.message.args).toEqual(request);
    resolveRequest(host, 'submitTask', {
      taskId: 'task-1',
      status: 'queued',
      deduplicated: false,
    });
    await submitted;

    const record = taskRecord({
      request: {
        purpose: 'chat',
        messages: [{ role: 'user', content: 'Explain vectors' }],
        route: { configId: 'cfg-1', model: 'openai/gpt-4o', reasoningLevel: 'high' },
        chat,
      },
    });
    const parsed = parseTaskRecord(record);
    expect(parsed.request.chat).toEqual(chat);
    expect(parsed.request.route?.reasoningLevel).toBe('high');

    expect(parseTaskCancelRequest({ taskId: 'task-1', chatStop: true })).toEqual({
      taskId: 'task-1',
      chatStop: true,
    });
    expect(() => parseTaskCancelRequest({ taskId: 'task-1', chatStop: 'yes' })).toThrow(
      /Malformed/,
    );
  });

  test('rejects malformed chat submissions before sending them', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const chat = {
      sessionId: 's1',
      turnId: 't1',
      learnerMessageId: 'm1',
      assistantMessageId: 'm2',
      modelId: MODEL_ID,
      create: true,
    };
    const base: TaskSubmitRequest = {
      idempotencyKey: 'key-chat-1',
      purpose: 'chat',
      messages: [{ role: 'user', content: 'Explain vectors' }],
      budget: { maxWallMs: 10_000 },
      deadlineAt: TIME,
      route: { configId: 'cfg-1', model: 'openai/gpt-4o' },
      chat,
    };
    const before = host.requests.length;
    const invalidRequests: unknown[] = [
      { ...base, purpose: 'generic' },
      { ...base, route: undefined },
      { ...base, route: { configId: 'other', model: 'openai/gpt-4o' } },
      { ...base, chat: { ...chat, modelId: 'cfg-1/other' } },
      {
        ...base,
        messages: [
          { role: 'user', content: 'one' },
          { role: 'user', content: 'two' },
        ],
      },
      { ...base, messages: [{ role: 'assistant', content: 'wrong role' }] },
      {
        ...base,
        messages: [
          {
            role: 'user',
            content: 'with image',
            images: [{ mimeType: 'image/png', dataBase64: 'aGk=' }],
          },
        ],
      },
      { ...base, messages: [{ role: 'user', content: '   ' }] },
      { ...base, chat: { ...chat, goal: '   ' } },
      { ...base, chat: { ...chat, assistantMessageId: 'm1' } },
      { ...base, chat: { ...chat, extra: true } },
    ];
    for (const candidate of invalidRequests) {
      await expect(client.submitTask(candidate as TaskSubmitRequest)).rejects.toBeInstanceOf(
        LlmSettingsError,
      );
    }
    expect(host.requests).toHaveLength(before);
  });

  test('applies shared chat bounds and strict shapes to chat payloads', () => {
    expect(
      parseChatSessionSummary(summary({ title: 'x'.repeat(CHAT_TITLE_MAX_LENGTH) })).title,
    ).toHaveLength(CHAT_TITLE_MAX_LENGTH);
    expect(() =>
      parseChatSessionSummary(summary({ title: 'x'.repeat(CHAT_TITLE_MAX_LENGTH + 1) })),
    ).toThrow(/Malformed/);
    expect(() => parseChatSessionSummary({ ...summary(), extra: true })).toThrow(/Malformed/);
    expect(() => parseChatSessionSummary(summary({ modelId: 'not-an-encoded-route' }))).toThrow(
      /Malformed/,
    );
    expect(() => parseChatSessionSummary(summary({ createdAt: 'not-a-timestamp' }))).toThrow(
      /Malformed/,
    );

    expect(
      parseChatSessionSummary(summary({ goal: 'g'.repeat(LLM_SETTINGS_STRING_MAX_LENGTH) })).goal,
    ).toHaveLength(LLM_SETTINGS_STRING_MAX_LENGTH);
    expect(() =>
      parseChatSessionSummary(summary({ goal: 'g'.repeat(LLM_SETTINGS_STRING_MAX_LENGTH + 1) })),
    ).toThrow(/Malformed/);

    expect(
      parseChatMessage(message({ text: 'é'.repeat(CHAT_MESSAGE_MAX_BYTES / 2) })).text,
    ).toHaveLength(CHAT_MESSAGE_MAX_BYTES / 2);
    expect(() =>
      parseChatMessage(message({ text: 'é'.repeat(CHAT_MESSAGE_MAX_BYTES / 2 + 1) })),
    ).toThrow(/Malformed/);
    expect(() => parseChatMessage(message({ status: 'stopped' }))).toThrow(/Malformed/);
    expect(parseChatMessage(message({ role: 'assistant', status: 'stopped' })).status).toBe(
      'stopped',
    );

    const oversizedText = 'a'.repeat(CHAT_MESSAGE_MAX_BYTES);
    const transcript = {
      session: summary(),
      messages: Array.from({ length: 5 }, (_, index) =>
        message({ id: `m${index}`, seq: index + 1, text: oversizedText }),
      ),
      hasOlder: false,
    };
    expect(5 * CHAT_MESSAGE_MAX_BYTES).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(() => parseChatTranscriptSnapshot(transcript)).toThrow(/Malformed/);
  });
});
