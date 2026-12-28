import { describe, expect, test } from 'vitest';
import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_TITLE_MAX_LENGTH,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  TUTOR_EFFECT_TEXT_MAX_LENGTH,
  TUTOR_INSTRUCTION_MAX_LENGTH,
  TUTOR_PROGRAM_GOAL_MAX_LENGTH,
  TUTOR_REVIEW_TOKEN_MAX_LENGTH,
  type ChatAssistantMessage,
  type ChatLearnerMessage,
  type ChatSessionSummary,
  type ChatTranscriptSnapshot,
  type ExerciseAction,
  type ExerciseActivity,
  type ExerciseItem,
  type ExerciseResult,
  type StudyAction,
  type StudyStep,
  type TaskRecord,
  type TaskSubmitRequest,
  type TutorAccess,
  type TutorEffect,
  type TutorProgram,
  type TutorProgramAction,
  type TutorProgramReview,
} from '@ophinion/protocol/llm';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import { FakeHost } from '../sync/test-utils/fake-host.js';
import { createLlmSettingsClient, LlmSettingsError } from './index.js';
import {
  parseChatMessage,
  parseChatSessionSummary,
  parseChatTranscriptSnapshot,
  parseChatTurn,
  parseExerciseAction,
  parseExerciseResult,
  parseGetActiveStudyStepArgs,
  parseGetTutorAccessArgs,
  parseSetTutorAccessArgs,
  parseStudyAction,
  parseStudyResult,
  parseStudyStep,
  parseTaskCancelRequest,
  parseTaskRecord,
  parseTutorAccess,
  parseTutorProgramAction,
  parseTutorProgramReview,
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

function message(overrides: Partial<ChatLearnerMessage> = {}): ChatLearnerMessage {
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

function assistantMessage(overrides: Partial<ChatAssistantMessage> = {}): ChatAssistantMessage {
  return {
    id: 'm1',
    turnId: 't1',
    seq: 2,
    role: 'assistant',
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
    expect(() => parseChatMessage({ ...message(), status: 'stopped' })).toThrow(/Malformed/);
    expect(parseChatMessage(assistantMessage({ status: 'stopped' })).status).toBe('stopped');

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

function exerciseActivity(): ExerciseActivity {
  const item: ExerciseItem = {
    questionId: 'question-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop phases',
    mode: 'recall',
    format: 'answer',
    origin: 'manual',
    repeat: false,
    document: {
      version: 1,
      occurrenceId: 'occ-exercise-1',
      blocks: [
        { id: 'block-1', kind: 'markdown', text: 'Explain the event loop.' },
        { id: 'block-2', kind: 'answer', label: 'Your explanation' },
        { id: 'block-3', kind: 'submit' },
      ],
    },
    reasoning: [],
    reasons: [],
    assistance: 'none',
  };
  return { kind: 'practice', stage: 'answer', items: [item], index: 0, part: 0 };
}

function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 's1',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop phases',
    topic: 'javascript',
    prompt: 'Explain the event loop phases.',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

function modelFreeSummary(overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: 's1',
    title: 'Study session',
    activeStepId: 'step-1',
    createdAt: TIME,
    updatedAt: TIME,
    lastActivityAt: TIME,
    busy: false,
    ...overrides,
  };
}

function tutorProgram(overrides: Partial<TutorProgram> = {}): TutorProgram {
  return {
    sessionId: 's1',
    messageId: 'assistant-1',
    generationId: 'generation-1',
    status: 'ready',
    updatedAt: TIME,
    ...overrides,
  };
}

function programRecord(overrides: Partial<ProgramGenerationRecord> = {}): ProgramGenerationRecord {
  return {
    id: 'generation-1',
    source: { kind: 'goal' },
    status: 'ready',
    attempts: 0,
    maxAttempts: 1,
    createdAt: TIME,
    updatedAt: TIME,
    ...overrides,
  };
}

function tutorEffect(
  overrides: Partial<Extract<TutorEffect, { kind: 'present' }>> = {},
): TutorEffect {
  return {
    kind: 'present',
    stepId: 'step-1',
    revision: 2,
    mode: 'hint',
    text: 'Consider isolation anomalies.',
    assisted: true,
    ...overrides,
  };
}

describe('tutor settings actions and shared validation', () => {
  test('sends exact tutor program and access commands and validates responses', async () => {
    const host = new FakeHost();
    let requestCount = 0;
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => {
        requestCount += 1;
        return `cmd-${requestCount}`;
      },
    });
    const base = { sessionId: 's1', messageId: 'assistant-1' };
    const actions: TutorProgramAction[] = [
      { ...base, kind: 'generate' },
      { ...base, kind: 'review', generationId: 'generation-1' },
      { ...base, kind: 'reject', generationId: 'generation-1' },
      { ...base, kind: 'cancel', generationId: 'generation-1' },
      {
        ...base,
        kind: 'apply',
        generationId: 'generation-1',
        reviewToken: 'review-token-1',
      },
      {
        ...base,
        kind: 'revise',
        generationId: 'generation-1',
        instruction: 'Make prerequisites explicit.',
        operationId: 'op-1',
      },
      { ...base, kind: 'retry', generationId: 'generation-1', operationId: 'retry-op-1' },
    ];
    for (const action of actions) {
      const review: TutorProgramReview = {
        program: tutorProgram(),
        record: programRecord(),
        reviewToken: 'review-token-1',
      };
      const promise = client.tutorProgramAction(action);
      expect(host.requests.at(-1)?.message).toEqual({
        type: 'llm.settings.request',
        requestId: `cmd-${requestCount}`,
        action: 'tutorProgramAction',
        args: action,
      });
      resolveRequest(host, 'tutorProgramAction', review);
      await expect(promise).resolves.toEqual(review);
    }

    const access: TutorAccess = { enabled: true, available: true };
    const getPromise = client.getTutorAccess({ modelId: MODEL_ID });
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: `cmd-${requestCount}`,
      action: 'getTutorAccess',
      args: { modelId: MODEL_ID },
    });
    resolveRequest(host, 'getTutorAccess', access);
    await expect(getPromise).resolves.toEqual(access);

    const disabled: TutorAccess = {
      enabled: false,
      available: false,
      reason: 'Provider cannot isolate tools.',
    };
    const setPromise = client.setTutorAccess({ modelId: MODEL_ID, enabled: false });
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: `cmd-${requestCount}`,
      action: 'setTutorAccess',
      args: { modelId: MODEL_ID, enabled: false },
    });
    resolveRequest(host, 'setTutorAccess', disabled);
    await expect(setPromise).resolves.toEqual(disabled);
  });

  test('propagates tutor settings errors and rejects malformed commands and responses', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    const base = { sessionId: 's1', messageId: 'assistant-1' };
    const invalidActions: unknown[] = [
      undefined,
      null,
      {},
      { ...base, kind: 'generate', extra: true },
      { ...base, kind: 'review' },
      { ...base, kind: 'review', generationId: '' },
      { ...base, kind: 'reject', generationId: 'g\n' },
      { ...base, kind: 'apply', generationId: 'generation-1' },
      { ...base, kind: 'apply', generationId: 'generation-1', reviewToken: '   ' },
      {
        ...base,
        kind: 'apply',
        generationId: 'generation-1',
        reviewToken: 't'.repeat(TUTOR_REVIEW_TOKEN_MAX_LENGTH + 1),
      },
      {
        ...base,
        kind: 'revise',
        generationId: 'generation-1',
        instruction: 'x',
      },
      {
        ...base,
        kind: 'revise',
        generationId: 'generation-1',
        instruction: '',
        operationId: 'op-1',
      },
      {
        ...base,
        kind: 'revise',
        generationId: 'generation-1',
        instruction: 'i'.repeat(TUTOR_INSTRUCTION_MAX_LENGTH + 1),
        operationId: 'op-1',
      },
      { ...base, kind: 'retry', generationId: 'generation-1' },
      { ...base, kind: 'retry', operationId: 'retry-op-1' },
      { ...base, kind: 'retry', generationId: 'generation-1', operationId: '   ' },
      {
        ...base,
        kind: 'retry',
        generationId: 'generation-1',
        operationId: 'retry-op-1',
        extra: true,
      },
      { sessionId: '', messageId: 'assistant-1', kind: 'generate' },
      { kind: 'generate' },
      { ...base, kind: 'unknown' },
    ];
    for (const action of invalidActions) {
      const failure = client.tutorProgramAction(action as TutorProgramAction);
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    for (const args of [
      undefined,
      null,
      {},
      { modelId: '' },
      { modelId: 'not-a-route' },
      { modelId: MODEL_ID, extra: true },
    ]) {
      const failure = client.getTutorAccess(args as { modelId: string });
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    for (const args of [
      undefined,
      null,
      { modelId: MODEL_ID },
      { modelId: MODEL_ID, enabled: 'yes' },
      { modelId: MODEL_ID, enabled: true, extra: true },
    ]) {
      const failure = client.setTutorAccess(args as { modelId: string; enabled: boolean });
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    expect(host.requests).toHaveLength(before);

    const errorPromise = client.tutorProgramAction({ ...base, kind: 'generate' });
    const errorRequest = host.requests.at(-1)!;
    errorRequest.resolve({
      requestId: errorRequest.message.requestId,
      action: 'tutorProgramAction',
      result: { program: tutorProgram(), record: programRecord() },
      error: {
        code: 'conflict',
        message: 'The reviewed program revision is stale.',
        retryable: false,
        domainCode: 'tutor_program_stale',
      },
    });
    await expect(errorPromise).rejects.toBeInstanceOf(LlmSettingsError);
    await expect(errorPromise).rejects.toMatchObject({
      envelope: { code: 'conflict', domainCode: 'tutor_program_stale', retryable: false },
    });

    const malformedReviews: unknown[] = [
      { program: tutorProgram(), record: programRecord(), extra: true },
      { program: { ...tutorProgram(), generationId: 'other-generation' }, record: programRecord() },
      { program: tutorProgram(), record: { ...programRecord(), status: 'pending' } },
      {
        program: tutorProgram(),
        record: programRecord(),
        reviewToken: 't'.repeat(TUTOR_REVIEW_TOKEN_MAX_LENGTH + 1),
      },
      { program: tutorProgram() },
      {},
    ];
    for (const review of malformedReviews) {
      const promise = client.tutorProgramAction({
        ...base,
        kind: 'review',
        generationId: 'generation-1',
      });
      resolveRequest(host, 'tutorProgramAction', review);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }
    for (const access of [
      {},
      { enabled: true },
      { enabled: true, available: false, reason: '' },
      { enabled: true, available: false, extra: true },
    ]) {
      const promise = client.getTutorAccess({ modelId: MODEL_ID });
      resolveRequest(host, 'getTutorAccess', access);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }
  });

  test('parses tutor turns, effects, program snapshots and access projections', () => {
    const turn = {
      sessionId: 's1',
      turnId: 't1',
      learnerMessageId: 'm1',
      assistantMessageId: 'm2',
      modelId: MODEL_ID,
      create: false,
    };
    expect(
      parseChatTurn({ ...turn, tutor: { intent: 'conversation', stepId: 'step-1', revision: 2 } }),
    ).toEqual({
      ...turn,
      tutor: { intent: 'conversation', stepId: 'step-1', revision: 2 },
    });
    expect(parseChatTurn(turn)).toEqual(turn);
    for (const tutor of [
      { intent: 'conversation', stepId: 'step-1' },
      { intent: 'conversation', revision: 2 },
      { intent: 'unknown' },
      { intent: 'teach' },
      { intent: 'response', stepId: 'step-1', revision: 2 },
      { intent: 'conversation', stepId: 'step-1', revision: -1 },
      { intent: 'conversation', stepId: 'step-1', revision: 2, extra: true },
    ]) {
      expect(() => parseChatTurn({ ...turn, tutor })).toThrow(/Malformed/);
    }

    const effect = tutorEffect();
    expect(parseChatMessage(assistantMessage({ tutor: effect }))).toMatchObject({ tutor: effect });
    expect(() => parseChatMessage(assistantMessage({ status: 'stopped', tutor: effect }))).toThrow(
      /Malformed/,
    );
    expect(() => parseChatMessage({ ...message(), text: 'not assistant', tutor: effect })).toThrow(
      /Malformed/,
    );
    for (const invalidEffect of [
      { ...effect, text: 't'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH + 1) },
      { ...effect, assisted: undefined },
      { kind: 'program', goal: '' },
      { kind: 'program', goal: 'g'.repeat(TUTOR_PROGRAM_GOAL_MAX_LENGTH + 1) },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: 'x',
        assisted: false,
        extra: true,
      },
    ]) {
      expect(() =>
        parseChatMessage(assistantMessage({ tutor: invalidEffect as TutorEffect })),
      ).toThrow(/Malformed/);
    }

    const session = summary({ activeStepId: undefined });
    const program = tutorProgram();
    const snapshot: ChatTranscriptSnapshot = {
      session,
      messages: [message(), assistantMessage({ tutor: effect })],
      program,
      hasOlder: false,
    };
    expect(parseChatTranscriptSnapshot(snapshot)).toEqual(snapshot);
    expect(() =>
      parseChatTranscriptSnapshot({
        ...snapshot,
        program: { ...program, sessionId: 'other-session' },
      }),
    ).toThrow(/Malformed/);
    expect(() =>
      parseChatTranscriptSnapshot({
        ...snapshot,
        messages: [message(), assistantMessage({ status: 'stopped', tutor: effect })],
      }),
    ).toThrow(/Malformed/);
    expect(() => parseChatTranscriptSnapshot({ ...snapshot, extra: true })).toThrow(/Malformed/);

    expect(parseTutorAccess({ enabled: true, available: true })).toEqual({
      enabled: true,
      available: true,
    });
    expect(parseGetTutorAccessArgs({ modelId: MODEL_ID })).toEqual({ modelId: MODEL_ID });
    expect(parseSetTutorAccessArgs({ modelId: MODEL_ID, enabled: true })).toEqual({
      modelId: MODEL_ID,
      enabled: true,
    });
    const action: TutorProgramAction = {
      sessionId: 's1',
      messageId: 'assistant-1',
      kind: 'generate',
    };
    expect(parseTutorProgramAction(action)).toEqual(action);
    const review: TutorProgramReview = { program, record: programRecord() };
    expect(parseTutorProgramReview(review)).toEqual(review);
    expect(() =>
      parseTutorProgramReview({ ...review, program: { ...program, generationId: 'other' } }),
    ).toThrow(/Malformed/);
    expect(() => parseGetTutorAccessArgs({ modelId: 'not-a-route' })).toThrow(/Malformed/);
    expect(() => parseSetTutorAccessArgs({ modelId: MODEL_ID })).toThrow(/Malformed/);
    expect(() => parseTutorAccess({ enabled: true, available: false, extra: true })).toThrow(
      /Malformed/,
    );
  });

  test('carries chat tutor metadata through submit and rejects custom tool fields', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const chat = {
      sessionId: 's1',
      turnId: 't1',
      learnerMessageId: 'm1',
      assistantMessageId: 'm2',
      modelId: MODEL_ID,
      create: true,
      tutor: { intent: 'conversation' as const },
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
    const submitted = client.submitTask(base);
    expect(host.requests.at(-1)?.message.args).toEqual(base);
    resolveRequest(host, 'submitTask', {
      taskId: 'task-1',
      status: 'queued',
      deduplicated: false,
    });
    await submitted;
    const parsed = parseTaskRecord(taskRecord({ request: { ...base } }));
    expect(parsed.request.chat?.tutor).toEqual(chat.tutor);

    const before = host.requests.length;
    for (const candidate of [
      { ...base, tools: { coreTools: ['learning.present'] } },
      { ...base, toolPolicy: { preapproved: [], unmatched: 'deny' } },
      { ...base, workspace: { kind: 'ephemeral' } },
      { ...base, chat: { ...chat, tutor: { intent: 'conversation', stepId: 'step-1' } } },
      { ...base, chat: { ...chat, tutor: { intent: 'conversation', revision: 1 } } },
      {
        ...base,
        chat: {
          ...chat,
          tutor: { intent: 'conversation', stepId: 'step-1', revision: 1, extra: true },
        },
      },
    ]) {
      await expect(client.submitTask(candidate as TaskSubmitRequest)).rejects.toBeInstanceOf(
        LlmSettingsError,
      );
      await expect(client.submitTask(candidate as TaskSubmitRequest)).rejects.toMatchObject({
        envelope: { code: 'invalid_request' },
      });
    }
    expect(host.requests).toHaveLength(before);
  });
});

describe('study settings actions and shared validation', () => {
  test('sends exact wire args for studyAction and getActiveStudyStep and parses results', async () => {
    const host = new FakeHost();
    let requestCount = 0;
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => {
        requestCount += 1;
        return `cmd-${requestCount}`;
      },
    });
    const base = { sessionId: 's1', operationId: 'op-1' };
    const step = studyStep();
    const result = { step, session: modelFreeSummary({ activeStepId: step.id }) };
    const actions: StudyAction[] = [
      { ...base, kind: 'start', action: 'learn' },
      {
        ...base,
        kind: 'start',
        action: 'placement',
        conceptId: 'concept-1',
        modelId: MODEL_ID,
        reasoningLevel: 'high',
      },
      { ...base, kind: 'answer', stepId: step.id, revision: 2, answer: 'Microtasks drain.' },
      { ...base, kind: 'reveal', stepId: step.id, revision: 2 },
      { ...base, kind: 'skip', stepId: step.id, revision: 2 },
      { ...base, kind: 'confirm', stepId: step.id, revision: 3, outcome: 'correct' },
      { ...base, kind: 'begin', stepId: step.id, revision: 0 },
    ];

    for (const action of actions) {
      const promise = client.studyAction(action);
      expect(host.requests.at(-1)?.message).toEqual({
        type: 'llm.settings.request',
        requestId: `cmd-${requestCount}`,
        action: 'studyAction',
        args: action,
      });
      resolveRequest(host, 'studyAction', result);
      await expect(promise).resolves.toEqual(result);
    }

    const activePromise = client.getActiveStudyStep();
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: `cmd-${requestCount}`,
      action: 'getActiveStudyStep',
      args: {},
    });
    resolveRequest(host, 'getActiveStudyStep', result);
    await expect(activePromise).resolves.toEqual(result);

    const scopedPromise = client.getActiveStudyStep({ sessionId: 's1' });
    expect(host.requests.at(-1)?.message).toEqual({
      type: 'llm.settings.request',
      requestId: `cmd-${requestCount}`,
      action: 'getActiveStudyStep',
      args: { sessionId: 's1' },
    });
    resolveRequest(host, 'getActiveStudyStep', { empty: 'nothing_due' });
    await expect(scopedPromise).resolves.toEqual({ empty: 'nothing_due' });
  });

  test('rejects malformed study commands and results without sending invalid args', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    const base = { sessionId: 's1', operationId: 'op-1' };
    const invalidActions: unknown[] = [
      undefined,
      null,
      {},
      { ...base, kind: 'start' },
      { ...base, kind: 'start', action: 'quiz' },
      { ...base, kind: 'answer', stepId: 'step-1', revision: 1 },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 1,
        answer: 'a'.repeat(4097),
      },
      { ...base, kind: 'confirm', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'confirm', stepId: 'step-1', revision: 1, outcome: 'unsure' },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: -1 },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: 1.5 },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: 1, extra: true },
      { ...base, operationId: '   ', kind: 'skip', stepId: 'step-1', revision: 1 },
      { ...base, sessionId: '', kind: 'begin', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'reveal', stepId: '', revision: 1 },
      { ...base, kind: 'start', action: 'learn', modelId: 'not-a-route' },
    ];
    for (const action of invalidActions) {
      const failure = client.studyAction(action as StudyAction);
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    for (const args of [{ sessionId: '' }, { sessionId: 's1', extra: true }, null]) {
      const failure = client.getActiveStudyStep(args as { sessionId?: string });
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
    }
    expect(host.requests).toHaveLength(before);

    const malformedResults: unknown[] = [
      { step: studyStep({ phase: 'completed', answer: 'Answer' }), session: summary() },
      { step: studyStep({ revealed: false, reference: 'Hidden reference' }), session: summary() },
      { step: studyStep(), empty: 'no_concepts' },
      { step: studyStep(), session: summary({ id: 'other-session' }) },
      { step: studyStep(), session: { ...summary(), extra: true } },
      { empty: 'unknown' },
    ];
    for (const result of malformedResults) {
      const promise = client.studyAction({
        ...base,
        kind: 'skip',
        stepId: 'step-1',
        revision: 1,
      });
      resolveRequest(host, 'studyAction', result);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }

    const activePromise = client.getActiveStudyStep({ sessionId: 's1' });
    resolveRequest(host, 'getActiveStudyStep', { step: studyStep(), empty: 'exhausted' });
    await expect(activePromise).rejects.toMatchObject({ envelope: { code: 'internal' } });
  });

  test('propagates study error envelopes instead of accepting a result', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const promise = client.studyAction({
      sessionId: 's1',
      operationId: 'op-1',
      kind: 'confirm',
      stepId: 'step-1',
      revision: 1,
      outcome: 'correct',
    });
    const request = host.requests.at(-1)!;
    request.resolve({
      requestId: request.message.requestId,
      action: 'studyAction',
      result: { step: studyStep(), session: summary({ activeStepId: 'step-1' }) },
      error: {
        code: 'conflict',
        message: 'The study step revision is out of date.',
        retryable: false,
        domainCode: 'study_step_stale',
      },
    });
    await expect(promise).rejects.toBeInstanceOf(LlmSettingsError);
    await expect(promise).rejects.toMatchObject({
      envelope: { code: 'conflict', domainCode: 'study_step_stale', retryable: false },
    });
  });

  test('parses study projections and refuses incompatible transcript variants', () => {
    const step = studyStep();
    expect(parseStudyStep(step)).toEqual(step);
    expect(() => parseStudyStep({ ...step, revealed: false, reference: 'Hidden' })).toThrow(
      /Malformed/,
    );
    expect(() => parseStudyStep({ ...step, phase: 'completed' })).toThrow(/Malformed/);
    expect(() => parseStudyStep({ ...step, extra: true })).toThrow(/Malformed/);

    const start: StudyAction = {
      sessionId: 's1',
      operationId: 'op-1',
      kind: 'start',
      action: 'learn',
    };
    expect(parseStudyAction(start)).toEqual(start);
    expect(() => parseStudyAction({ ...start, extra: true })).toThrow(/Malformed/);
    expect(() =>
      parseStudyAction({ ...start, kind: 'answer', stepId: step.id, revision: 1 }),
    ).toThrow(/Malformed/);

    const session = modelFreeSummary({ activeStepId: step.id });
    expect(parseStudyResult({ step, session })).toEqual({ step, session });
    expect(() => parseStudyResult({ step, session, empty: 'exhausted' })).toThrow(/Malformed/);
    expect(() => parseStudyResult({ step, session: summary({ id: 'other-session' }) })).toThrow(
      /Malformed/,
    );
    expect(parseGetActiveStudyStepArgs({})).toEqual({});
    expect(parseGetActiveStudyStepArgs({ sessionId: 's1' })).toEqual({ sessionId: 's1' });
    expect(() => parseGetActiveStudyStepArgs({ sessionId: '' })).toThrow(/Malformed/);

    expect(parseChatSessionSummary(modelFreeSummary())).toEqual(modelFreeSummary());
    expect(() => parseChatSessionSummary({ ...summary(), modelId: null })).toThrow(/Malformed/);
    expect(() => parseChatSessionSummary({ ...summary(), activeStepId: 'step\n' })).toThrow(
      /Malformed/,
    );

    const studyCard = {
      id: step.id,
      turnId: 'study-turn-1',
      seq: 1,
      role: 'study',
      text: step.title,
      step,
      createdAt: TIME,
    };
    expect(parseChatMessage(studyCard)).toEqual(studyCard);
    expect(() => parseChatMessage({ ...studyCard, text: 'Wrong title' })).toThrow(/Malformed/);
    expect(() => parseChatMessage({ ...studyCard, status: 'stopped' })).toThrow(/Malformed/);

    const legacy = {
      session: modelFreeSummary({ activeStepId: undefined }),
      messages: [message()],
      hasOlder: false,
    };
    expect(parseChatTranscriptSnapshot(legacy)).toMatchObject({
      messages: [{ role: 'learner' }],
      hasOlder: false,
    });
    const activeTranscript = {
      session,
      messages: [studyCard],
      activeStep: step,
      hasOlder: false,
    };
    expect(parseChatTranscriptSnapshot(activeTranscript)).toEqual(activeTranscript);
    expect(() =>
      parseChatTranscriptSnapshot({
        ...activeTranscript,
        activeStep: studyStep({ sessionId: 'other-session' }),
      }),
    ).toThrow(/Malformed/);
    expect(() =>
      parseChatTranscriptSnapshot({
        ...activeTranscript,
        messages: [{ ...studyCard, role: 'future-role' }],
      }),
    ).toThrow(/Malformed/);
  });
});

describe('exercise settings actions and shared validation', () => {
  test('sends exact wire args for exerciseAction and parses results', async () => {
    const host = new FakeHost();
    let requestCount = 0;
    const client = createLlmSettingsClient(host, {
      requestIdFactory: () => {
        requestCount += 1;
        return `cmd-${requestCount}`;
      },
    });
    const actions: ExerciseAction[] = [
      { sessionId: 's1', operationId: 'op-1', kind: 'list' },
      { sessionId: 's1', operationId: 'op-2', kind: 'list', conceptId: 'concept-1', before: 'q1' },
      {
        sessionId: 's1',
        operationId: 'op-3',
        kind: 'inspect',
        pin: { questionId: 'q1', questionRevision: 1 },
      },
      {
        sessionId: 's1',
        operationId: 'op-4',
        kind: 'start',
        conceptId: 'concept-1',
        mode: 'recall',
        guided: true,
      },
      {
        sessionId: 's1',
        operationId: 'op-5',
        kind: 'test',
        count: 3,
        repeat: true,
      },
      {
        sessionId: 's1',
        operationId: 'op-6',
        stepId: 'step-1',
        revision: 2,
        kind: 'respond',
        answer: 'Microtasks drain.',
      },
    ];
    const results: ExerciseResult[] = [
      { notice: 'Ready' },
      { job: { jobId: 'job-1', status: 'ready', oneOff: true } },
      { before: 'q1' },
    ];
    for (const [index, action] of actions.entries()) {
      const result = results[index % results.length]!;
      const promise = client.exerciseAction(action);
      expect(host.requests.at(-1)?.message).toEqual({
        type: 'llm.settings.request',
        requestId: `cmd-${requestCount}`,
        action: 'exerciseAction',
        args: action,
      });
      resolveRequest(host, 'exerciseAction', result);
      await expect(promise).resolves.toEqual(result);
    }
  });

  test('rejects malformed exercise actions and results without leaking private drafts', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const before = host.requests.length;
    const privateMarker = 'private-rubric-steep-hill-4412';
    const malformed: unknown[] = [
      undefined,
      null,
      {},
      { sessionId: 's1', operationId: 'op-1', kind: 'start', action: 'learn' },
      { sessionId: 's1', operationId: 'op-1', kind: 'list', extra: true },
      {
        sessionId: 's1',
        operationId: 'op-1',
        kind: 'save',
        draft: {
          conceptId: 'concept-1',
          mode: 'recall',
          format: 'answer',
          prompt: 'x'.repeat(4097),
          reference: privateMarker,
        },
      },
      {
        sessionId: 's1',
        operationId: 'op-1',
        stepId: 'step-1',
        revision: 1,
        kind: 'respond',
        answer: 'x'.repeat(2049),
      },
      {
        sessionId: 's1',
        operationId: 'op-1',
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: MODEL_ID,
        count: 1,
        oneOff: true,
        consent: false,
      },
    ];
    for (const action of malformed) {
      const failure = client.exerciseAction(action as ExerciseAction);
      await expect(failure).rejects.toBeInstanceOf(LlmSettingsError);
      await expect(failure).rejects.toMatchObject({ envelope: { code: 'invalid_request' } });
      try {
        await failure;
      } catch (error) {
        expect(String(error)).not.toContain(privateMarker);
        expect(JSON.stringify((error as LlmSettingsError).envelope)).not.toContain(privateMarker);
      }
    }
    expect(host.requests).toHaveLength(before);

    for (const result of [
      { extra: true },
      { notice: 'x'.repeat(1025) },
      { session: { ...summary(), extra: true } },
    ]) {
      const promise = client.exerciseAction({
        sessionId: 's1',
        operationId: 'op-1',
        kind: 'list',
      });
      resolveRequest(host, 'exerciseAction', result);
      await expect(promise).rejects.toMatchObject({ envelope: { code: 'internal' } });
    }
  });

  test('propagates exercise error envelopes and validates strict shared shapes', async () => {
    const host = new FakeHost();
    const client = createLlmSettingsClient(host);
    const promise = client.exerciseAction({
      sessionId: 's1',
      operationId: 'op-1',
      kind: 'respond',
      stepId: 'step-1',
      revision: 2,
      answer: 'Answer',
    });
    const request = host.requests.at(-1)!;
    request.resolve({
      requestId: request.message.requestId,
      action: 'exerciseAction',
      result: { notice: 'Ready' },
      error: {
        code: 'conflict',
        message: 'The exercise step revision is out of date.',
        retryable: false,
        domainCode: 'exercise_step_stale',
      },
    });
    await expect(promise).rejects.toBeInstanceOf(LlmSettingsError);
    await expect(promise).rejects.toMatchObject({
      envelope: { code: 'conflict', domainCode: 'exercise_step_stale', retryable: false },
    });

    const start: ExerciseAction = {
      sessionId: 's1',
      operationId: 'op-1',
      kind: 'start',
      conceptId: 'concept-1',
    };
    expect(parseExerciseAction(start)).toEqual(start);
    expect(() => parseExerciseAction({ ...start, extra: true })).toThrow(/Malformed/);
    expect(() => parseExerciseAction({ ...start, kind: 'finishTest', acceptGaps: true })).toThrow(
      /Malformed/,
    );
    expect(parseExerciseResult({ notice: 'Ready' })).toEqual({ notice: 'Ready' });
    expect(() => parseExerciseResult({ notice: 'Ready', extra: true })).toThrow(/Malformed/);
  });

  test('preserves exercise activity on study steps, active lookups and exercise results', () => {
    const activity = exerciseActivity();
    const step = studyStep({ title: 'Practice', prompt: 'Practice', exercise: activity });
    expect(parseStudyStep(step)).toEqual(step);
    const result: ExerciseResult = {
      step,
      session: modelFreeSummary({ activeStepId: step.id }),
      notice: 'Ready',
    };
    expect(parseExerciseResult(result)).toEqual(result);
    expect(
      parseStudyResult({ step, session: modelFreeSummary({ activeStepId: step.id }) }),
    ).toEqual({ step, session: modelFreeSummary({ activeStepId: step.id }) });
    expect(() =>
      parseExerciseResult({
        step,
        session: modelFreeSummary({ activeStepId: step.id }),
        preview: { ...result.step!, extra: true },
      }),
    ).toThrow(/Malformed/);
  });
});
