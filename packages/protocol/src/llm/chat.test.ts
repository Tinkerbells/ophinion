import { describe, expect, expectTypeOf, test } from 'vitest';
import type { ProgramGenerationRecord } from '../program/descriptor.js';
import type { SyncArgsOf, SyncDeltaOf, SyncLiveOf, SyncSnapshotOf } from '../sync/descriptor.js';
import {
  CHAT_MESSAGE_MAX_BYTES,
  CHAT_PAGE_MAX_BYTES,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TITLE_MAX_LENGTH,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  LLM_ROUTE_ID_MAX_LENGTH,
  LLM_ROUTE_ID_SEPARATOR,
  LLM_SYNC_GLOBAL_SCOPE,
  LlmChatSessionsSchemas,
  LlmChatTranscriptSchemas,
  ChatMessageSchema,
  ChatSessionDeleteResultSchema,
  ChatSessionDeleteSchema,
  ChatSessionForkSchema,
  ChatSessionSummarySchema,
  ChatSessionUpdateSchema,
  ChatSessionsEventSchema,
  ChatSessionsSnapshotSchema,
  ChatTranscriptEventSchema,
  ChatTranscriptSnapshotSchema,
  ChatTurnSchema,
  ChatTurnTutorSchema,
  ChatAssistantMessageSchema,
  ChatTextMessageSchema,
  GetActiveStudyStepArgsSchema,
  GetTutorAccessArgsSchema,
  SetTutorAccessArgsSchema,
  TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH,
  TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH,
  TUTOR_EFFECT_TEXT_MAX_LENGTH,
  TUTOR_INSTRUCTION_MAX_LENGTH,
  TUTOR_PROGRAM_GOAL_MAX_LENGTH,
  TUTOR_RESPONSE_TEXT,
  TUTOR_REVIEW_TOKEN_MAX_LENGTH,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  TutorAccessSchema,
  TutorAssessmentEffectSchema,
  TutorEffectModeSchema,
  TutorEffectSchema,
  TutorIntentSchema,
  TutorPresentEffectSchema,
  TutorProgramActionSchema,
  TutorProgramReviewSchema,
  TutorProgramSchema,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  STUDY_STEP_PROMPT_MAX_LENGTH,
  STUDY_STEP_REFERENCE_MAX_LENGTH,
  STUDY_STEP_TITLE_MAX_LENGTH,
  STUDY_STEP_TOPIC_MAX_LENGTH,
  StudyActionSchema,
  StudyResultSchema,
  StudyStepSchema,
  TaskCancelRequestSchema,
  TaskRecordSchema,
  TaskRequestSchema,
  TaskSubmitRequestSchema,
  decodeEncodedRouteId,
  llmSyncResources,
} from './index.js';
import type {
  ChatAssistantMessage,
  ChatSessionSummary,
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatSessionsSyncArgs,
  ChatStudyMessage,
  ChatTextMessage,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTranscriptSyncArgs,
  StudyAction,
  StudyStep,
  TutorAccess,
  TutorEffect,
  TutorIntent,
  TutorProgram,
  TutorProgramAction,
  TutorProgramReview,
} from './descriptor.js';

const now = '2026-12-26T00:00:00.000Z';
const earlier = '2026-12-25T00:00:00.000Z';

const encodedModelId = `${encodeURIComponent('provider/a b')}${LLM_ROUTE_ID_SEPARATOR}org/model:latest`;

const chatTurn = {
  sessionId: 'session-1',
  turnId: 'turn-1',
  learnerMessageId: 'learner-1',
  assistantMessageId: 'assistant-1',
  modelId: encodedModelId,
  create: true,
  goal: 'Refresh frontend interview fundamentals',
};

function chatSubmit(overrides: Record<string, unknown> = {}) {
  return {
    purpose: 'chat',
    idempotencyKey: 'task-1',
    messages: [{ role: 'user' as const, content: 'Explain event loops.' }],
    route: { configId: 'provider/a b', model: 'org/model:latest', reasoningLevel: 'high' },
    chat: chatTurn,
    budget: { maxWallMs: 10_000 },
    deadlineAt: now,
    ...overrides,
  };
}

const sessionSummary: ChatSessionSummary = {
  id: 'session-1',
  title: 'Event loop review',
  modelId: encodedModelId,
  reasoningLevel: 'high',
  goal: 'Refresh frontend interview fundamentals',
  contextUsedTokens: 2048,
  createdAt: earlier,
  updatedAt: now,
  lastActivityAt: now,
  busy: false,
};

const messages: ChatTextMessage[] = [
  {
    id: 'learner-1',
    turnId: 'turn-1',
    seq: 1,
    role: 'learner',
    text: 'Explain event loops.',
    createdAt: now,
  },
  {
    id: 'assistant-1',
    turnId: 'turn-1',
    seq: 2,
    role: 'assistant',
    text: 'The event loop schedules callbacks.',
    status: 'stopped',
    createdAt: now,
    truncated: true,
  },
];

describe('chat task metadata schemas', () => {
  test('chat submissions require purpose, route, one plain user message and encoded model id', () => {
    expect(TaskSubmitRequestSchema.parse(chatSubmit()).chat).toEqual({
      ...chatTurn,
      modelId: encodedModelId,
    });
    expect(
      ChatTurnSchema.parse({ ...chatTurn, modelId: encodeURIComponent('cfg-1') + '/' + 'gpt-4o' })
        .create,
    ).toBe(true);

    const invalid = [
      chatSubmit({ purpose: 'grading' }),
      chatSubmit({ route: undefined }),
      chatSubmit({ route: { configId: 'provider-b', model: 'org/model:latest' } }),
      chatSubmit({ route: { configId: 'provider/a b', model: 'other/model' } }),
      chatSubmit({ messages: [] }),
      chatSubmit({ messages: [{ role: 'user', content: '' }] }),
      chatSubmit({ messages: [{ role: 'user', content: '   ' }] }),
      chatSubmit({ messages: [{ role: 'user', content: '\n\t' }] }),
      chatSubmit({ messages: [...chatSubmit().messages, { role: 'user', content: 'again' }] }),
      chatSubmit({ messages: [{ role: 'assistant', content: 'not from client' }] }),
      chatSubmit({ messages: [{ role: 'user', content: 'x', name: 'tool' }] }),
      chatSubmit({ messages: [{ role: 'user', content: 'x', toolCallId: 'call-1' }] }),
      chatSubmit({ messages: [{ role: 'user', content: 'x', images: [] }] }),
      chatSubmit({ chat: { ...chatTurn, create: 'yes' } }),
      chatSubmit({ chat: { ...chatTurn, sessionId: '' } }),
      chatSubmit({ chat: { ...chatTurn, turnId: '   ' } }),
      chatSubmit({ chat: { ...chatTurn, learnerMessageId: 7 } }),
      chatSubmit({ chat: { ...chatTurn, assistantMessageId: 'x'.repeat(129) } }),
      chatSubmit({ chat: { ...chatTurn, learnerMessageId: chatTurn.assistantMessageId } }),
      chatSubmit({ chat: { ...chatTurn, reasoning: 'high' } }),
      chatSubmit({ chat: { ...chatTurn, sessionId: 'session\u0000' } }),
      chatSubmit({ chat: { ...chatTurn, turnId: 'turn\n' } }),
      chatSubmit({ chat: { ...chatTurn, learnerMessageId: 'learner\u007f' } }),
      chatSubmit({ chat: { ...chatTurn, assistantMessageId: 'assistant\u0085' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: 'provider name/model' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: '/model' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: 'cfg/' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: '%E0%A4%A/model' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: '%00/model' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: 'cfg/mo\u0001del' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: 'cfg/ ' } }),
      chatSubmit({ chat: { ...chatTurn, modelId: `cfg/${'m'.repeat(201)}` } }),
      chatSubmit({ chat: { ...chatTurn, modelId: `${'c'.repeat(LLM_ROUTE_ID_MAX_LENGTH)}/m` } }),
      chatSubmit({ chat: { ...chatTurn, goal: '   ' } }),
    ];
    for (const value of invalid) {
      expect(TaskSubmitRequestSchema.safeParse(value).success).toBe(false);
    }
  });

  test('generic tasks without chat metadata are unchanged', () => {
    const generic = {
      purpose: 'grading',
      idempotencyKey: 'task-2',
      messages: [
        { role: 'system', content: 'Grade this.' },
        { role: 'user', content: 'Answer' },
      ],
      budget: { maxWallMs: 10_000 },
      deadlineAt: now,
    };
    expect(TaskSubmitRequestSchema.safeParse(generic).success).toBe(true);
    expect(TaskSubmitRequestSchema.safeParse({ ...generic, purpose: 'chat' }).success).toBe(true);
    expect(TaskSubmitRequestSchema.safeParse({ ...generic, extra: 'ignored' }).success).toBe(true);
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...generic,
        messages: [
          { role: 'assistant', content: 'x' },
          { role: 'user', content: 'y', images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }] },
        ],
      }).success,
    ).toBe(true);
  });

  test('persisted task requests may carry server-expanded history', () => {
    const expanded = {
      ...chatSubmit(),
      messages: [
        { role: 'user', content: 'First question.' },
        { role: 'assistant', content: 'First answer.' },
        { role: 'user', content: 'Second question.' },
      ],
    };
    expect(TaskRequestSchema.safeParse(expanded).success).toBe(true);
    expect(TaskSubmitRequestSchema.safeParse(expanded).success).toBe(false);
    expect(expanded.messages).toHaveLength(3);

    const record = TaskRecordSchema.parse({
      id: 'task-1',
      callerId: 'local',
      idempotencyKey: 'task-1',
      payloadHash: 'abc',
      purpose: 'chat',
      request: expanded,
      routeSnapshot: {
        configId: 'provider/a b',
        providerType: 'openai-compatible',
        model: 'org/model:latest',
        toolPolicy: { preapproved: [], unmatched: 'deny' },
        workspaceId: null,
        fallbacks: [],
      },
      budget: { maxWallMs: 10_000 },
      deadlineAt: now,
      status: 'running',
      attempts: 1,
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      result: null,
      error: null,
      usage: null,
      toolCalls: { total: 0, events: [] },
      permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
      workspaceId: null,
      schemaVersion: 3,
    });
    expect(record.request.messages).toHaveLength(3);
    expect(record.request.chat?.sessionId).toBe('session-1');
  });

  test('task cancel carries optional explicit chat stop flag', () => {
    expect(TaskCancelRequestSchema.parse({ taskId: 'task-1' })).toEqual({ taskId: 'task-1' });
    expect(TaskCancelRequestSchema.parse({ taskId: 'task-1', chatStop: true })).toEqual({
      taskId: 'task-1',
      chatStop: true,
    });
    expect(TaskCancelRequestSchema.parse({ taskId: 'task-1', chatStop: false }).chatStop).toBe(
      false,
    );
    expect(TaskCancelRequestSchema.safeParse({ taskId: 'task-1', chatStop: 'yes' }).success).toBe(
      false,
    );
    expect(TaskCancelRequestSchema.safeParse({ taskId: '', chatStop: true }).success).toBe(false);
  });
});

describe('chat session and transcript schemas', () => {
  test('summary round-trips optional metadata and rejects malformed fields', () => {
    expect(ChatSessionSummarySchema.parse(sessionSummary)).toEqual(sessionSummary);
    expect(
      ChatSessionSummarySchema.parse({
        id: 'session-minimal',
        title: 'New session',
        modelId: 'cfg-1/model-1',
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        busy: true,
      }),
    ).toEqual({
      id: 'session-minimal',
      title: 'New session',
      modelId: 'cfg-1/model-1',
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      busy: true,
    });

    const invalid = [
      { ...sessionSummary, id: '' },
      { ...sessionSummary, id: 'session\n' },
      { ...sessionSummary, id: 'session\u0000' },
      { ...sessionSummary, title: '' },
      { ...sessionSummary, title: '   ' },
      { ...sessionSummary, title: 't'.repeat(CHAT_TITLE_MAX_LENGTH + 1) },
      { ...sessionSummary, modelId: 'cfg-1' },
      { ...sessionSummary, modelId: 'cfg-1/' },
      { ...sessionSummary, modelId: 'cfg 1/model' },
      { ...sessionSummary, modelId: 'cfg%2f1/model' },
      { ...sessionSummary, modelId: 'cfg%00/model' },
      { ...sessionSummary, modelId: 'cfg/m\u0007' },
      { ...sessionSummary, reasoning: 'high' },
      { ...sessionSummary, goal: '   ' },
      { ...sessionSummary, reasoningLevel: '   ' },
      { ...sessionSummary, contextUsedTokens: -1 },
      { ...sessionSummary, contextUsedTokens: 1.5 },
      { ...sessionSummary, createdAt: 'not-a-date' },
      { ...sessionSummary, updatedAt: '' },
      { ...sessionSummary, busy: 'false' },
    ];
    for (const value of invalid) {
      expect(ChatSessionSummarySchema.safeParse(value).success).toBe(false);
    }
  });

  test('message text is bounded by UTF-8 bytes and roles/status remain structural', () => {
    const base = messages[0]!;
    expect(ChatMessageSchema.parse(base)).toEqual(base);
    expect(
      ChatMessageSchema.parse({ ...base, text: 'a'.repeat(CHAT_MESSAGE_MAX_BYTES) }).text,
    ).toHaveLength(CHAT_MESSAGE_MAX_BYTES);
    expect(
      ChatMessageSchema.safeParse({ ...base, text: 'a'.repeat(CHAT_MESSAGE_MAX_BYTES + 1) })
        .success,
    ).toBe(false);
    expect(
      ChatMessageSchema.safeParse({ ...base, text: 'é'.repeat(CHAT_MESSAGE_MAX_BYTES / 2) })
        .success,
    ).toBe(true);
    expect(
      ChatMessageSchema.safeParse({ ...base, text: 'é'.repeat(CHAT_MESSAGE_MAX_BYTES / 2 + 1) })
        .success,
    ).toBe(false);
    expect(
      ChatMessageSchema.safeParse({ ...base, text: '😀'.repeat(CHAT_MESSAGE_MAX_BYTES / 4) })
        .success,
    ).toBe(true);
    expect(
      ChatMessageSchema.safeParse({ ...base, text: '😀'.repeat(CHAT_MESSAGE_MAX_BYTES / 4 + 1) })
        .success,
    ).toBe(false);

    const invalid = [
      { ...base, id: '' },
      { ...base, id: 'message\u0000' },
      { ...base, turnId: '   ' },
      { ...base, turnId: 'turn\u007f' },
      { ...base, seq: -1 },
      { ...base, seq: 1.5 },
      { ...base, role: 'system' },
      { ...base, status: 'failed' },
      { ...base, reasoning: 'hidden' },
      { ...base, createdAt: 'yesterday' },
      { ...base, truncated: 'yes' },
      { ...base, role: 'learner', status: 'stopped' },
    ];
    for (const value of invalid) {
      expect(ChatMessageSchema.safeParse(value).success).toBe(false);
    }
    expect(ChatMessageSchema.safeParse({ ...base, status: 'stopped' }).success).toBe(false);
    expect(
      ChatMessageSchema.safeParse({ ...base, role: 'assistant', status: 'stopped' }).success,
    ).toBe(true);
  });

  test('snapshots and events enforce page limits, ordering metadata and truncation markers', () => {
    const sessionsSnapshot: ChatSessionsSnapshot = {
      sessions: [sessionSummary],
      hasOlder: true,
      truncated: false,
    };
    expect(ChatSessionsSnapshotSchema.parse(sessionsSnapshot)).toEqual(sessionsSnapshot);
    expect(
      ChatSessionsSnapshotSchema.safeParse({
        ...sessionsSnapshot,
        sessions: Array.from({ length: CHAT_SESSIONS_PAGE_LIMIT_MAX + 1 }, (_, index) => ({
          ...sessionSummary,
          id: `session-${index}`,
        })),
      }).success,
    ).toBe(false);
    expect(
      ChatSessionsSnapshotSchema.safeParse({ ...sessionsSnapshot, hasOlder: undefined }).success,
    ).toBe(false);
    expect(
      ChatSessionsSnapshotSchema.safeParse({ ...sessionsSnapshot, extra: 'nope' }).success,
    ).toBe(false);
    expect(
      ChatSessionsSnapshotSchema.safeParse({
        ...sessionsSnapshot,
        sessions: [{ ...sessionSummary, reasoning: 'hidden' }],
      }).success,
    ).toBe(false);

    const transcriptSnapshot: ChatTranscriptSnapshot = {
      session: sessionSummary,
      messages,
      hasOlder: true,
      truncated: true,
    };
    expect(ChatTranscriptSnapshotSchema.parse(transcriptSnapshot)).toEqual(transcriptSnapshot);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({
        session: sessionSummary,
        messages: [
          { ...messages[0], id: 'm1', text: 'a'.repeat(262_144) },
          { ...messages[0], id: 'm2', text: 'a'.repeat(262_144) },
          { ...messages[0], id: 'm3', text: 'a'.repeat(262_144) },
          { ...messages[0], id: 'm4', text: 'a'.repeat(262_144) },
          { ...messages[0], id: 'm5', text: 'a'.repeat(2_000) },
        ],
        hasOlder: false,
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({
        session: sessionSummary,
        messages: Array.from({ length: CHAT_TRANSCRIPT_PAGE_LIMIT_MAX + 1 }, (_, index) => ({
          ...messages[0],
          id: `message-${index}`,
        })),
        hasOlder: false,
      }).success,
    ).toBe(false);
    expect(CHAT_PAGE_MAX_BYTES).toBe(1_048_576);

    const upsert: ChatSessionsEvent = { kind: 'upsert', session: sessionSummary };
    const removeSession: ChatSessionsEvent = { kind: 'remove', sessionId: 'session-1' };
    expect(ChatSessionsEventSchema.parse(upsert)).toEqual(upsert);
    expect(ChatSessionsEventSchema.parse(removeSession)).toEqual(removeSession);
    expect(ChatSessionsEventSchema.safeParse({ kind: 'remove', sessionId: '' }).success).toBe(
      false,
    );
    expect(
      ChatSessionsEventSchema.safeParse({ kind: 'delete', sessionId: 'session-1' }).success,
    ).toBe(false);

    const append: ChatTranscriptEvent = {
      kind: 'append',
      session: sessionSummary,
      messages,
    };
    expect(ChatTranscriptEventSchema.parse(append)).toEqual(append);
    expect(ChatTranscriptEventSchema.parse({ kind: 'remove', sessionId: 'session-1' })).toEqual({
      kind: 'remove',
      sessionId: 'session-1',
    });
    expect(
      ChatTranscriptEventSchema.safeParse({
        ...append,
        messages: [...messages, messages[0]],
      }).success,
    ).toBe(false);
    expect(ChatTranscriptEventSchema.safeParse({ ...append, messages: [] }).success).toBe(false);
    expect(ChatTranscriptEventSchema.safeParse({ ...append, kind: 'reset' }).success).toBe(false);
    expect(ChatTranscriptEventSchema.safeParse({ ...append, extra: 'nope' }).success).toBe(false);
    expect(
      ChatTranscriptEventSchema.safeParse({
        ...append,
        messages: [{ ...messages[0], role: 'learner', status: 'stopped' }],
      }).success,
    ).toBe(false);
    expect(ChatSessionsEventSchema.safeParse({ ...upsert, reasoning: 'hidden' }).success).toBe(
      false,
    );
    expect(
      ChatSessionsEventSchema.safeParse({
        ...upsert,
        session: { ...sessionSummary, reasoning: 'hidden' },
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({ ...transcriptSnapshot, extra: 'nope' }).success,
    ).toBe(false);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({
        ...transcriptSnapshot,
        messages: [{ ...messages[0], reasoning: 'hidden' }],
      }).success,
    ).toBe(false);
  });

  test('page budget uses whole serialized payloads including JSON escaping and metadata', () => {
    const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const fourEmpty = Array.from({ length: 4 }, (_, index) => ({
      ...messages[0]!,
      id: `message-${index}`,
      seq: index + 1,
      role: 'assistant' as const,
      text: '',
    }));
    const parsedBase = ChatTranscriptSnapshotSchema.parse({
      session: sessionSummary,
      messages: fourEmpty,
      hasOlder: false,
    });
    const remaining = CHAT_PAGE_MAX_BYTES - serializedBytes(parsedBase);
    let budget = remaining;
    const atBudgetMessages = parsedBase.messages.map((message) => {
      const length = Math.min(CHAT_MESSAGE_MAX_BYTES, budget);
      budget -= length;
      return { ...message, text: 'a'.repeat(length) };
    });
    expect(budget).toBe(0);
    expect(atBudgetMessages[3]!.text.length).toBeLessThan(CHAT_MESSAGE_MAX_BYTES);
    const atBudget = { ...parsedBase, messages: atBudgetMessages };
    expect(serializedBytes(atBudget)).toBe(CHAT_PAGE_MAX_BYTES);
    expect(ChatTranscriptSnapshotSchema.safeParse(atBudget).success).toBe(true);
    const overBudget = {
      ...atBudget,
      messages: atBudgetMessages.map((message, index) =>
        index === 3 ? { ...message, text: `${message.text}a` } : message,
      ),
    };
    expect(serializedBytes(overBudget)).toBe(CHAT_PAGE_MAX_BYTES + 1);
    expect(ChatTranscriptSnapshotSchema.safeParse(overBudget).success).toBe(false);

    const sumUnderBudgetButMetadataOver = {
      session: sessionSummary,
      messages: Array.from({ length: 4 }, (_, index) => ({
        ...messages[0]!,
        id: `big-${index}`,
        seq: index + 1,
        text: 'a'.repeat(CHAT_MESSAGE_MAX_BYTES - 1),
      })),
      hasOlder: false,
    };
    expect(serializedBytes(sumUnderBudgetButMetadataOver)).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(ChatTranscriptSnapshotSchema.safeParse(sumUnderBudgetButMetadataOver).success).toBe(
      false,
    );

    const escapedSnapshot = {
      session: sessionSummary,
      messages: [{ ...messages[0]!, id: 'escaped', text: '\u0000'.repeat(200_000) }],
      hasOlder: false,
    };
    expect(Buffer.byteLength(escapedSnapshot.messages[0]!.text, 'utf8')).toBeLessThanOrEqual(
      CHAT_MESSAGE_MAX_BYTES,
    );
    expect(serializedBytes(escapedSnapshot)).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(ChatTranscriptSnapshotSchema.safeParse(escapedSnapshot).success).toBe(false);

    const escapedEvent = {
      kind: 'append' as const,
      session: sessionSummary,
      messages: [{ ...messages[1]!, id: 'escaped-event', text: '\u0000'.repeat(200_000) }],
    };
    expect(serializedBytes(escapedEvent)).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(ChatTranscriptEventSchema.safeParse(escapedEvent).success).toBe(false);

    const sessionsOverBudget = {
      sessions: Array.from({ length: CHAT_SESSIONS_PAGE_LIMIT_MAX }, (_, index) => ({
        ...sessionSummary,
        id: `session-${index}`,
        goal: '\u0000'.repeat(2_000),
      })),
      hasOlder: false,
    };
    expect(serializedBytes(sessionsOverBudget)).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(ChatSessionsSnapshotSchema.safeParse(sessionsOverBudget).success).toBe(false);
  });

  test('settings command schemas validate session updates, forks and deletes', () => {
    const update = {
      sessionId: 'session-1',
      modelId: encodedModelId,
      reasoningLevel: 'high',
      goal: null,
    };
    expect(ChatSessionUpdateSchema.parse(update)).toEqual(update);
    expect(ChatSessionUpdateSchema.parse({ sessionId: 'session-1', modelId: 'cfg-1/m' })).toEqual({
      sessionId: 'session-1',
      modelId: 'cfg-1/m',
    });
    expect(ChatSessionUpdateSchema.safeParse({ ...update, sessionId: '' }).success).toBe(false);
    expect(ChatSessionUpdateSchema.safeParse({ ...update, modelId: 'cfg-1' }).success).toBe(false);
    expect(ChatSessionUpdateSchema.safeParse({ ...update, reasoningLevel: '  ' }).success).toBe(
      false,
    );
    expect(ChatSessionUpdateSchema.safeParse({ ...update, reasoning: 'high' }).success).toBe(false);
    expect(ChatSessionUpdateSchema.safeParse({ ...update, callerId: 'local' }).success).toBe(false);
    expect(ChatSessionUpdateSchema.safeParse({ ...update, goal: '   ' }).success).toBe(false);

    expect(ChatSessionForkSchema.parse({ sessionId: 'session-1', messageId: 'message-1' })).toEqual(
      {
        sessionId: 'session-1',
        messageId: 'message-1',
      },
    );
    expect(ChatSessionForkSchema.safeParse({ sessionId: 'session-1' }).success).toBe(false);
    expect(
      ChatSessionForkSchema.safeParse({ sessionId: 'session-1', messageId: ' ' }).success,
    ).toBe(false);
    expect(
      ChatSessionForkSchema.safeParse({ sessionId: 'session-1', messageId: 'message-1', extra: 1 })
        .success,
    ).toBe(false);

    expect(ChatSessionDeleteSchema.parse({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1',
    });
    expect(ChatSessionDeleteResultSchema.parse({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1',
    });
    expect(ChatSessionDeleteSchema.safeParse({ sessionId: 1 }).success).toBe(false);
    expect(
      ChatSessionDeleteSchema.safeParse({ sessionId: 'session-1', callerId: 'local' }).success,
    ).toBe(false);
    expect(ChatSessionDeleteResultSchema.safeParse({}).success).toBe(false);
    expect(
      ChatSessionDeleteResultSchema.safeParse({ sessionId: 'session-1', extra: true }).success,
    ).toBe(false);
    expect(ChatSessionDeleteSchema.safeParse({ sessionId: 'session\r' }).success).toBe(false);
  });
});

describe('chat sync resources and pagination', () => {
  test('descriptors expose stream prefixes, keys and wire types', () => {
    expect(llmSyncResources.chatSessions).toMatchObject({
      kind: 'stream',
      prefix: 'llm.chatSessions',
      requestType: 'llm.chatSessions.sync.request',
      responseType: 'llm.chatSessions.sync.response',
      updateType: 'llm.chatSessions.update',
    });
    expect(llmSyncResources.chatSessions.key({})).toBe(LLM_SYNC_GLOBAL_SCOPE);
    expect(llmSyncResources.chatTranscript).toMatchObject({
      kind: 'stream',
      prefix: 'llm.chatTranscript',
      requestType: 'llm.chatTranscript.sync.request',
      responseType: 'llm.chatTranscript.sync.response',
      updateType: 'llm.chatTranscript.update',
    });
    expect(llmSyncResources.chatTranscript.key({ sessionId: 'session-1' })).toBe('session-1');

    expectTypeOf<
      SyncArgsOf<typeof llmSyncResources.chatSessions>
    >().toEqualTypeOf<ChatSessionsSyncArgs>();
    expectTypeOf<
      SyncSnapshotOf<typeof llmSyncResources.chatSessions>
    >().toEqualTypeOf<ChatSessionsSnapshot>();
    expectTypeOf<
      SyncDeltaOf<typeof llmSyncResources.chatSessions>
    >().toEqualTypeOf<ChatSessionsEvent>();
    expectTypeOf<
      SyncLiveOf<typeof llmSyncResources.chatSessions>
    >().toEqualTypeOf<ChatSessionsEvent>();
    expectTypeOf<
      SyncArgsOf<typeof llmSyncResources.chatTranscript>
    >().toEqualTypeOf<ChatTranscriptSyncArgs>();
    expectTypeOf<
      SyncSnapshotOf<typeof llmSyncResources.chatTranscript>
    >().toEqualTypeOf<ChatTranscriptSnapshot>();
    expectTypeOf<
      SyncDeltaOf<typeof llmSyncResources.chatTranscript>
    >().toEqualTypeOf<ChatTranscriptEvent>();
    expectTypeOf<
      SyncLiveOf<typeof llmSyncResources.chatTranscript>
    >().toEqualTypeOf<ChatTranscriptEvent>();
  });

  test('session stream requests, responses and updates validate pages and frames', () => {
    const request = {
      type: 'llm.chatSessions.sync.request',
      requestId: 'r1',
      args: {},
      subscribe: {},
      sync: { epoch: 'e1', afterSyncId: 4 },
      page: { direction: 'after', cursor: 4, limit: CHAT_SESSIONS_PAGE_LIMIT_MAX },
    };
    expect(LlmChatSessionsSchemas.request.parse(request)).toEqual(request);
    for (const page of [
      { direction: 'tail' },
      { direction: 'tail', cursor: 0 },
      { direction: 'before', cursor: 1_700_000_000_000, limit: 50 },
    ]) {
      expect(LlmChatSessionsSchemas.request.safeParse({ ...request, page }).success).toBe(true);
    }
    for (const page of [
      { direction: 'before' },
      { direction: 'before', limit: CHAT_SESSIONS_PAGE_LIMIT_MAX + 1 },
      { direction: 'tail', cursor: -1 },
      { direction: 'tail', cursor: '2026-12-26' },
      { direction: 'tail', callerId: 'local' },
      { direction: 'older' },
    ]) {
      expect(LlmChatSessionsSchemas.request.safeParse({ ...request, page }).success).toBe(false);
    }
    expect(LlmChatSessionsSchemas.request.safeParse({ ...request, args: null }).success).toBe(
      false,
    );
    expect(
      LlmChatSessionsSchemas.request.safeParse({ ...request, args: { callerId: 'local' } }).success,
    ).toBe(false);
    expect(
      LlmChatSessionsSchemas.request.safeParse({
        ...request,
        type: 'llm.chatSessions.sync.response',
      }).success,
    ).toBe(false);

    const snapshotResponse = {
      type: 'llm.chatSessions.sync.response',
      payload: {
        requestId: 'r1',
        subscriptionId: 's1',
        sync: {
          mode: 'snapshot',
          epoch: 'e1',
          headSyncId: 9,
          startSyncId: 5,
          hasOlder: true,
          reason: 'no_cursor',
        },
        snapshot: { sessions: [sessionSummary], hasOlder: true, truncated: false },
        error: null,
      },
    };
    expect(LlmChatSessionsSchemas.response.parse(snapshotResponse)).toEqual(snapshotResponse);

    const deltaResponse = {
      type: 'llm.chatSessions.sync.response',
      payload: {
        requestId: 'r2',
        sync: { mode: 'changes', epoch: 'e1', headSyncId: 10, hasNewer: true },
        delta: { kind: 'remove', sessionId: 'session-1' },
        error: null,
      },
    };
    expect(LlmChatSessionsSchemas.response.parse(deltaResponse)).toEqual(deltaResponse);

    const update = {
      type: 'llm.chatSessions.update',
      payload: {
        subscriptionId: 's1',
        epoch: 'e1',
        prevSyncId: 9,
        syncId: 10,
        event: { kind: 'upsert', session: sessionSummary },
      },
    };
    expect(LlmChatSessionsSchemas.update.parse(update)).toEqual(update);
    expect(
      LlmChatSessionsSchemas.update.safeParse({
        ...update,
        payload: {
          ...update.payload,
          event: { kind: 'upsert', session: { ...sessionSummary, busy: 'no' } },
        },
      }).success,
    ).toBe(false);
  });

  test('transcript stream requests require a session id and bound pages, deltas and events', () => {
    const request = {
      type: 'llm.chatTranscript.sync.request',
      requestId: 'r1',
      args: { sessionId: 'session-1' },
      subscribe: {},
      sync: { epoch: 'e1', afterSyncId: 4 },
      page: { direction: 'before', cursor: 2, limit: CHAT_TRANSCRIPT_PAGE_LIMIT_MAX },
    };
    expect(LlmChatTranscriptSchemas.request.parse(request)).toEqual(request);
    for (const page of [
      { direction: 'tail' },
      { direction: 'tail', cursor: 0 },
      { direction: 'before', cursor: 42, limit: 100 },
      { direction: 'after', cursor: 7, limit: 100 },
    ]) {
      expect(LlmChatTranscriptSchemas.request.safeParse({ ...request, page }).success).toBe(true);
    }
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        page: { direction: 'tail', limit: CHAT_TRANSCRIPT_PAGE_LIMIT_MAX + 1 },
      }).success,
    ).toBe(false);
    expect(LlmChatTranscriptSchemas.request.safeParse({ ...request, args: {} }).success).toBe(
      false,
    );
    expect(
      LlmChatTranscriptSchemas.request.safeParse({ ...request, args: { sessionId: '' } }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({ ...request, args: { sessionId: ' ' } }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        args: { sessionId: 'session-1', extra: true },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        args: { sessionId: 'session-1', callerId: 'local' },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        args: { sessionId: 'session\u0000' },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        page: { direction: 'before' },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.request.safeParse({
        ...request,
        page: { direction: 'tail', callerId: 'local' },
      }).success,
    ).toBe(false);

    const snapshotResponse = {
      type: 'llm.chatTranscript.sync.response',
      payload: {
        requestId: 'r1',
        subscriptionId: 's1',
        sync: { mode: 'snapshot', epoch: 'e1', headSyncId: 9, hasOlder: true },
        snapshot: { session: sessionSummary, messages, hasOlder: true, truncated: false },
        error: null,
      },
    };
    expect(LlmChatTranscriptSchemas.response.parse(snapshotResponse)).toEqual(snapshotResponse);

    const appendEvent: ChatTranscriptEvent = {
      kind: 'append',
      session: sessionSummary,
      messages,
    };
    const deltaResponse = {
      type: 'llm.chatTranscript.sync.response',
      payload: {
        requestId: 'r2',
        sync: { mode: 'changes', epoch: 'e1', headSyncId: 10 },
        delta: appendEvent,
        error: null,
      },
    };
    expect(LlmChatTranscriptSchemas.response.parse(deltaResponse)).toEqual(deltaResponse);

    const update = {
      type: 'llm.chatTranscript.update',
      payload: {
        subscriptionId: 's1',
        epoch: 'e1',
        prevSyncId: 9,
        syncId: 10,
        event: appendEvent,
      },
    };
    expect(LlmChatTranscriptSchemas.update.parse(update)).toEqual(update);
    expect(
      LlmChatTranscriptSchemas.update.safeParse({
        ...update,
        payload: {
          ...update.payload,
          event: { kind: 'append', session: sessionSummary, messages: [] },
        },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.update.safeParse({
        ...update,
        payload: { ...update.payload, event: { kind: 'remove', sessionId: ' ' } },
      }).success,
    ).toBe(false);
    expect(
      LlmChatTranscriptSchemas.response.safeParse({
        ...snapshotResponse,
        payload: {
          ...snapshotResponse.payload,
          snapshot: {
            ...snapshotResponse.payload.snapshot,
            messages: [
              { ...messages[0], id: 'm1', text: 'a'.repeat(262_144) },
              { ...messages[0], id: 'm2', text: 'a'.repeat(262_144) },
              { ...messages[0], id: 'm3', text: 'a'.repeat(262_144) },
              { ...messages[0], id: 'm4', text: 'a'.repeat(262_144) },
              { ...messages[0], id: 'm5', text: 'a'.repeat(2_000) },
            ],
          },
        },
      }).success,
    ).toBe(false);
  });
});

function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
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

function studyMessage(overrides: Partial<ChatStudyMessage> = {}): ChatStudyMessage {
  const step = overrides.step ?? studyStep();
  return {
    id: step.id,
    turnId: 'study-turn-1',
    seq: 1,
    role: 'study',
    text: step.title,
    createdAt: now,
    ...overrides,
    step,
  };
}

describe('study step and action schemas', () => {
  test('valid step phases round-trip and enforce phase, answer, reveal and outcome constraints', () => {
    const valid: StudyStep[] = [
      studyStep(),
      studyStep({ phase: 'explaining' }),
      studyStep({ phase: 'discussing', answer: 'Microtasks drain after each task.' }),
      studyStep({ phase: 'awaiting_assessment', answer: 'Microtasks drain after each task.' }),
      studyStep({
        phase: 'completed',
        answer: 'Microtasks drain after each task.',
        outcome: 'correct',
        syncId: 12,
        revealed: true,
        reference: 'Reference explanation',
      }),
      studyStep({ phase: 'skipped', answer: 'Submitted before skip' }),
      studyStep({ phase: 'skipped' }),
      studyStep({
        mode: 'diagnostic',
        reason: 'diagnostic',
        phase: 'awaiting_assessment',
        answer: '',
        revealed: true,
      }),
      studyStep({
        mode: 'diagnostic',
        reason: 'diagnostic',
        phase: 'awaiting_assessment',
        revealed: true,
        reference: 'Known reference',
      }),
      studyStep({ phase: 'awaiting_answer', revealed: true }),
      studyStep({
        phase: 'completed',
        answer: 'Partial answer',
        outcome: 'partial',
        readOnly: true,
      }),
      studyStep({
        conceptVersion: 'sha256:abc',
        title: 't'.repeat(STUDY_STEP_TITLE_MAX_LENGTH),
        topic: 't'.repeat(STUDY_STEP_TOPIC_MAX_LENGTH),
        prompt: 'p'.repeat(STUDY_STEP_PROMPT_MAX_LENGTH),
      }),
      studyStep({
        phase: 'awaiting_assessment',
        answer: 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH),
        revealed: true,
        reference: 'r'.repeat(STUDY_STEP_REFERENCE_MAX_LENGTH),
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId: encodedModelId },
      }),
      studyStep({
        phase: 'completed',
        answer: 'Retained tutor question',
        outcome: 'correct',
        readOnly: true,
        tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: {
          messageId: 'assistant-1',
          callId: 'x'.repeat(128),
          modelId: encodedModelId,
        },
      }),
    ];
    for (const step of valid) {
      expect(StudyStepSchema.parse(step)).toEqual(step);
    }

    const invalid: unknown[] = [
      studyStep({ revealed: false, reference: 'Hidden reference' }),
      studyStep({ mode: 'diagnostic', reason: 'new' }),
      studyStep({ mode: 'recall', reason: 'diagnostic' }),
      studyStep({ phase: 'completed', answer: 'Answer' }),
      studyStep({ phase: 'skipped', outcome: 'correct' }),
      studyStep({ phase: 'awaiting_assessment', answer: 'Answer', outcome: 'correct' }),
      studyStep({ phase: 'awaiting_answer', answer: 'Answer' }),
      studyStep({ phase: 'explaining', answer: 'Answer' }),
      studyStep({ phase: 'discussing', answer: '   ' }),
      studyStep({ phase: 'discussing' }),
      studyStep({ phase: 'awaiting_assessment' }),
      studyStep({ phase: 'completed', outcome: 'correct' }),
      studyStep({ phase: 'awaiting_assessment', answer: 'Answer', syncId: 5 }),
      studyStep({ phase: 'skipped', answer: 'Answer', syncId: 5 }),
      studyStep({ id: '' }),
      studyStep({ id: 'step\n' }),
      studyStep({ sessionId: '  ' }),
      studyStep({ conceptId: 'concept\u0000' }),
      studyStep({ conceptVersion: '   ' }),
      studyStep({ conceptVersion: 'v'.repeat(129) }),
      studyStep({ title: '   ' }),
      studyStep({ title: 't'.repeat(STUDY_STEP_TITLE_MAX_LENGTH + 1) }),
      studyStep({ topic: '' }),
      studyStep({ topic: 't'.repeat(STUDY_STEP_TOPIC_MAX_LENGTH + 1) }),
      studyStep({ prompt: '   ' }),
      studyStep({ prompt: 'p'.repeat(STUDY_STEP_PROMPT_MAX_LENGTH + 1) }),
      studyStep({ phase: 'discussing', answer: 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH + 1) }),
      studyStep({ revealed: true, reference: '   ' }),
      studyStep({ revealed: true, reference: 'r'.repeat(STUDY_STEP_REFERENCE_MAX_LENGTH + 1) }),
      studyStep({ revision: -1 }),
      studyStep({ revision: 1.5 }),
      studyStep({ revision: Number.MAX_SAFE_INTEGER + 1 }),
      studyStep({ phase: 'completed', answer: 'Answer', outcome: 'correct', syncId: -1 }),
      studyStep({ phase: 'completed', answer: 'Answer', outcome: 'correct', syncId: 1.5 }),
      studyStep({ final: 'extra' } as Partial<StudyStep> as StudyStep),
      studyStep({ phase: 'ignored' as StudyStep['phase'] }),
      studyStep({ mode: 'explain' as StudyStep['mode'] }),
      studyStep({ reason: 'due' as StudyStep['reason'] }),
      studyStep({ phase: 'completed', answer: 'Answer', outcome: 'maybe' as StudyStep['outcome'] }),
      studyStep({ revealed: 'yes' as unknown as boolean }),
      studyStep({ readOnly: 'no' as unknown as boolean }),
      studyStep({
        tutorRequest: { messageId: '', callId: 'call-1', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant\n', callId: 'call-1', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: '', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: '   ', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: 'call\n', modelId: encodedModelId },
      }),
      studyStep({
        tutorRequest: {
          messageId: 'assistant-1',
          callId: 'c'.repeat(129),
          modelId: encodedModelId,
        },
      }),
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId: 'not-a-route' },
      }),
      studyStep({
        tutorRequest: {
          messageId: 'assistant-1',
          callId: 'call-1',
          modelId: encodedModelId,
          extra: 1,
        } as unknown as StudyStep['tutorRequest'],
      }),
      studyStep({ tutorRequest: null as unknown as StudyStep['tutorRequest'] }),
    ];
    for (const step of invalid) {
      expect(StudyStepSchema.safeParse(step).success).toBe(false);
    }
  });

  test('session summaries allow absent model and active step while session updates keep a model', () => {
    const sessionWithoutModel = {
      id: 'session-1',
      title: 'Event loop review',
      activeStepId: 'step-1',
      createdAt: earlier,
      updatedAt: now,
      lastActivityAt: now,
      busy: false,
    };
    expect(ChatSessionSummarySchema.parse(sessionWithoutModel)).toEqual(sessionWithoutModel);
    expect(ChatSessionSummarySchema.parse({ ...sessionSummary, activeStepId: 'step-1' })).toEqual({
      ...sessionSummary,
      activeStepId: 'step-1',
    });
    for (const invalid of [
      { ...sessionSummary, modelId: null },
      { ...sessionSummary, activeStepId: '' },
      { ...sessionSummary, activeStepId: 'step\n' },
      { ...sessionSummary, modelId: 'not-a-route' },
    ]) {
      expect(ChatSessionSummarySchema.safeParse(invalid).success).toBe(false);
    }
    expect(
      ChatSessionUpdateSchema.safeParse({ sessionId: 'session-1', reasoningLevel: 'high' }).success,
    ).toBe(false);
  });

  test('study messages are strict, share the title and coexist with old text history', () => {
    const step = studyStep();
    const message = studyMessage({ step });
    expect(ChatMessageSchema.parse(message)).toEqual(message);
    expect(ChatMessageSchema.parse(messages[0])).toEqual(messages[0]);
    expect(ChatMessageSchema.parse(messages[1])).toEqual(messages[1]);

    const invalid: unknown[] = [
      { ...message, text: 'Different title' },
      { ...message, status: 'stopped' },
      { ...message, extra: true },
      { ...message, step: undefined },
      { ...message, step: studyStep({ revealed: false, reference: 'Hidden' }) },
      { ...message, role: 'tool' },
      { ...message, text: '   ' },
      { ...message, id: '' },
      { ...message, role: 'assistant', step },
      { ...message, step: undefined, role: 'study' },
    ];
    for (const candidate of invalid) {
      expect(ChatMessageSchema.safeParse(candidate).success).toBe(false);
    }
    expect(ChatMessageSchema.safeParse({ ...messages[0], status: 'stopped' }).success).toBe(false);
    expect(ChatMessageSchema.parse({ ...messages[1], status: 'stopped' })).toMatchObject({
      status: 'stopped',
    });
  });

  test('transcript snapshots project activeStep with session, phase and budget checks', () => {
    const step = studyStep();
    const session = { ...sessionSummary, activeStepId: step.id };
    const snapshot: ChatTranscriptSnapshot = {
      session,
      messages: [messages[0]!, studyMessage({ step }), messages[1]!],
      activeStep: step,
      hasOlder: false,
    };
    expect(ChatTranscriptSnapshotSchema.parse(snapshot)).toEqual(snapshot);

    const legacy: ChatTranscriptSnapshot = {
      session: {
        id: 'session-1',
        title: 'Legacy history',
        createdAt: earlier,
        updatedAt: now,
        lastActivityAt: now,
        busy: false,
      },
      messages: [messages[0]!, messages[1]!],
      hasOlder: false,
    };
    expect(ChatTranscriptSnapshotSchema.parse(legacy)).toEqual(legacy);

    const invalid: unknown[] = [
      {
        ...snapshot,
        activeStep: studyStep({ phase: 'completed', answer: 'Answer', outcome: 'correct' }),
      },
      {
        ...snapshot,
        activeStep: studyStep({ phase: 'skipped' }),
      },
      {
        ...snapshot,
        activeStep: studyStep({ sessionId: 'other-session' }),
      },
      {
        ...snapshot,
        session: { ...session, activeStepId: 'other-step' },
      },
      {
        ...snapshot,
        messages: [studyMessage({ step: studyStep({ sessionId: 'other-session' }) })],
      },
      { ...snapshot, activeStep: { ...step, extra: true } },
      { ...snapshot, extra: true },
    ];
    for (const candidate of invalid) {
      expect(ChatTranscriptSnapshotSchema.safeParse(candidate).success).toBe(false);
    }

    const oversized: unknown = {
      ...snapshot,
      messages: Array.from({ length: 4 }, (_, index) => ({
        ...messages[0],
        id: `large-${index}`,
        seq: index + 1,
        text: 'a'.repeat(261_000),
      })),
      activeStep: studyStep({ prompt: 'p'.repeat(32_000) }),
    };
    expect(JSON.stringify(oversized).length).toBeGreaterThan(CHAT_PAGE_MAX_BYTES);
    expect(ChatTranscriptSnapshotSchema.safeParse(oversized).success).toBe(false);
  });

  test('study transcript events upsert active and terminal steps under strict session rules', () => {
    const step = studyStep();
    const activeSession = { ...sessionSummary, activeStepId: step.id };
    const activeEvent: ChatTranscriptEvent = {
      kind: 'study',
      session: activeSession,
      message: studyMessage({ step }),
    };
    expect(ChatTranscriptEventSchema.parse(activeEvent)).toEqual(activeEvent);
    expect(
      LlmChatTranscriptSchemas.update.parse({
        type: 'llm.chatTranscript.update',
        payload: {
          subscriptionId: 's1',
          epoch: 'e1',
          prevSyncId: 1,
          syncId: 2,
          event: activeEvent,
        },
      }),
    ).toMatchObject({ payload: { event: activeEvent } });

    const completed = studyStep({
      phase: 'completed',
      answer: 'Microtasks drain first.',
      outcome: 'correct',
      syncId: 12,
    });
    const doneEvent: ChatTranscriptEvent = {
      kind: 'study',
      session: sessionSummary,
      message: studyMessage({ step: completed, seq: 3 }),
    };
    expect(ChatTranscriptEventSchema.parse(doneEvent)).toEqual(doneEvent);

    const invalid: unknown[] = [
      {
        ...activeEvent,
        session: { ...sessionSummary, activeStepId: undefined },
      },
      {
        ...activeEvent,
        session: { ...sessionSummary, activeStepId: 'other-step' },
      },
      {
        ...doneEvent,
        session: { ...sessionSummary, activeStepId: completed.id },
      },
      {
        ...activeEvent,
        message: { ...studyMessage({ step }), text: 'Mismatched title' },
      },
      {
        ...activeEvent,
        message: { ...studyMessage({ step }), status: 'stopped' },
      },
      {
        ...activeEvent,
        message: studyMessage({ step: studyStep({ sessionId: 'other-session' }) }),
      },
      {
        ...activeEvent,
        message: studyMessage({ step: studyStep({ phase: 'completed' }) }),
      },
      {
        kind: 'append',
        session: activeSession,
        messages: [studyMessage({ step })],
      },
      {
        ...activeEvent,
        extra: true,
      },
      {
        kind: 'append',
        session: sessionSummary,
        messages: [{ ...messages[0], role: 'tool' }],
      },
    ];
    for (const candidate of invalid) {
      expect(ChatTranscriptEventSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('study actions are strict bounded variants with required answer and outcome fields', () => {
    const base = { sessionId: 'session-1', operationId: 'op-1' };
    const valid: StudyAction[] = [
      { ...base, kind: 'start', action: 'learn' },
      {
        ...base,
        kind: 'start',
        action: 'next',
        conceptId: 'concept-1',
        modelId: encodedModelId,
        reasoningLevel: 'high',
      },
      { ...base, kind: 'start', action: 'review' },
      { ...base, kind: 'start', action: 'placement' },
      { ...base, kind: 'answer', stepId: 'step-1', revision: 0, answer: '' },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 2,
        answer: 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH),
      },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 2,
        answer: 'Explicit paid review answer',
        reviewModelId: encodedModelId,
      },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'skip', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'confirm', stepId: 'step-1', revision: 1, outcome: 'partial' },
      { ...base, kind: 'begin', stepId: 'step-1', revision: 1 },
    ];
    for (const action of valid) {
      expect(StudyActionSchema.parse(action)).toEqual(action);
    }

    const invalid: unknown[] = [
      { ...base, kind: 'start' },
      { ...base, kind: 'start', action: 'quiz' },
      { ...base, kind: 'start', action: 'learn', stepId: 'step-1' },
      { ...base, kind: 'start', action: 'learn', modelId: 'not-a-route' },
      { ...base, kind: 'start', action: 'learn', modelId: 'cfg/model', reasoningLevel: '   ' },
      { ...base, kind: 'answer', stepId: 'step-1', revision: 1 },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 1,
        answer: 'a'.repeat(STUDY_STEP_ANSWER_MAX_LENGTH + 1),
      },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 1,
        answer: 'Answer',
        reviewModelId: 'not-a-route',
      },
      {
        ...base,
        kind: 'answer',
        stepId: 'step-1',
        revision: 1,
        answer: 'Answer',
        reviewModelId: '',
      },
      { ...base, kind: 'confirm', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'confirm', stepId: 'step-1', revision: 1, outcome: 'unsure' },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: 1, answer: 'extra' },
      { ...base, kind: 'skip', stepId: 'step-1', revision: 1, outcome: 'correct' },
      { ...base, kind: 'begin', stepId: 'step-1', revision: 1, extra: true },
      { ...base, kind: 'reveal', stepId: '', revision: 1 },
      { ...base, kind: 'reveal', stepId: 'step\n', revision: 1 },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: -1 },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: 1.5 },
      { ...base, kind: 'reveal', stepId: 'step-1', revision: Number.MAX_SAFE_INTEGER + 1 },
      { sessionId: '', operationId: 'op-1', kind: 'reveal', stepId: 'step-1', revision: 1 },
      { sessionId: 'session-1', operationId: '   ', kind: 'reveal', stepId: 'step-1', revision: 1 },
      {
        sessionId: 'session-1',
        operationId: 'op\u0000',
        kind: 'reveal',
        stepId: 'step-1',
        revision: 1,
      },
      {
        sessionId: 'session-1',
        operationId: 'o'.repeat(129),
        kind: 'reveal',
        stepId: 'step-1',
        revision: 1,
      },
      { sessionId: 'session-1', kind: 'reveal', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'unknown', stepId: 'step-1', revision: 1 },
      { ...base, kind: 'reveal', revision: 1 },
      null,
      [],
    ];
    for (const action of invalid) {
      expect(StudyActionSchema.safeParse(action).success).toBe(false);
    }

    expect(GetActiveStudyStepArgsSchema.parse({})).toEqual({});
    expect(GetActiveStudyStepArgsSchema.parse({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1',
    });
    for (const invalidArgs of [
      { sessionId: '' },
      { sessionId: '  ' },
      { sessionId: 'session\n' },
      { sessionId: 'session-1', extra: true },
      null,
      [],
    ]) {
      expect(GetActiveStudyStepArgsSchema.safeParse(invalidArgs).success).toBe(false);
    }
  });

  test('study results are strict, bounded and cannot mix empty with a step', () => {
    const step = studyStep();
    const valid = [
      {},
      { session: sessionSummary },
      { step, session: sessionSummary },
      { empty: 'no_concepts' },
      { empty: 'nothing_due' },
      { empty: 'no_reviews' },
      { empty: 'exhausted' },
    ];
    for (const result of valid) {
      expect(StudyResultSchema.parse(result)).toEqual(result);
    }
    const invalid: unknown[] = [
      { step, empty: 'exhausted' },
      { step, session: { ...sessionSummary, id: 'other-session' } },
      { empty: 'unknown' },
      { step, extra: true },
      { step: studyStep({ phase: 'completed' }) },
      { session: { ...sessionSummary, modelId: null } },
      { step: studyStep({ revealed: false, reference: 'Hidden' }) },
    ];
    for (const result of invalid) {
      expect(StudyResultSchema.safeParse(result).success).toBe(false);
    }
  });
});

function tutorProgram(overrides: Partial<TutorProgram> = {}): TutorProgram {
  return {
    sessionId: 'session-1',
    messageId: 'offer-1',
    generationId: 'generation-1',
    status: 'ready',
    updatedAt: now,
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
    createdAt: earlier,
    updatedAt: now,
    ...overrides,
  };
}

describe('tutor turn, effect and program schemas', () => {
  test('validates tutor intents and rejects legacy verbs', () => {
    const intents: TutorIntent[] = ['conversation', 'response'];
    for (const intent of intents) {
      expect(TutorIntentSchema.parse(intent)).toBe(intent);
    }
    for (const legacyIntent of [
      'ask',
      'teach',
      'hint',
      'example',
      'interview',
      'assess',
      'program',
    ]) {
      expect(TutorIntentSchema.safeParse(legacyIntent).success, legacyIntent).toBe(false);
      expect(ChatTurnTutorSchema.safeParse({ intent: legacyIntent }).success).toBe(false);
      expect(
        TaskSubmitRequestSchema.safeParse({
          ...chatSubmit(),
          chat: { ...chatTurn, tutor: { intent: legacyIntent } },
        }).success,
      ).toBe(false);
    }
    expect(TutorIntentSchema.safeParse('grade').success).toBe(false);
    expect(TutorIntentSchema.safeParse('ASK').success).toBe(false);

    const conversationTurns = [
      { intent: 'conversation' as const },
      { intent: 'conversation' as const, stepId: 'step-1', revision: 0 },
    ];
    for (const tutor of conversationTurns) {
      expect(ChatTurnTutorSchema.parse(tutor)).toEqual(tutor);
      expect(ChatTurnSchema.parse({ ...chatTurn, tutor }).tutor).toEqual(tutor);
    }
    const responseTurn = {
      intent: 'response' as const,
      stepId: 'step-1',
      revision: 0,
      operationId: 'op-1',
    };
    expect(ChatTurnTutorSchema.parse(responseTurn)).toEqual(responseTurn);
    expect(ChatTurnSchema.parse({ ...chatTurn, tutor: responseTurn }).tutor).toEqual(responseTurn);

    const invalidTutors: unknown[] = [
      { intent: 'conversation', stepId: 'step-1' },
      { intent: 'conversation', revision: 0 },
      { intent: 'conversation', operationId: 'op-1' },
      { intent: 'conversation', stepId: 'step-1', revision: 0, operationId: 'op-1' },
      { intent: 'conversation', stepId: '', revision: 0 },
      { intent: 'conversation', stepId: 'step\n', revision: 0 },
      { intent: 'conversation', stepId: 'step-1', revision: -1 },
      { intent: 'conversation', stepId: 'step-1', revision: 1.5 },
      { intent: 'conversation', stepId: 'step-1', revision: Number.MAX_SAFE_INTEGER + 1 },
      { intent: 'conversation', extra: true },
      { intent: 'response' },
      { intent: 'response', stepId: 'step-1', revision: 0 },
      { intent: 'response', stepId: 'step-1', operationId: 'op-1' },
      { intent: 'response', revision: 0, operationId: 'op-1' },
      { intent: 'response', stepId: 'step-1', revision: 0, operationId: '   ' },
      { intent: 'response', stepId: 'step-1', revision: 0, operationId: 'op\n' },
      {
        intent: 'response',
        stepId: 'step-1',
        revision: 0,
        operationId: 'o'.repeat(129),
      },
      { intent: 'response', stepId: '', revision: 0, operationId: 'op-1' },
      { intent: 'response', stepId: 'step-1', revision: -1, operationId: 'op-1' },
      { intent: 'response', stepId: 'step-1', revision: 0, operationId: 'op-1', extra: true },
      {},
    ];
    for (const tutor of invalidTutors) {
      expect(ChatTurnTutorSchema.safeParse(tutor).success, JSON.stringify(tutor)).toBe(false);
      expect(ChatTurnSchema.safeParse({ ...chatTurn, tutor }).success).toBe(false);
    }
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        chat: { ...chatTurn, tutor: undefined },
      }).success,
    ).toBe(true);
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        chat: { ...chatTurn, tutor: { intent: 'conversation' } },
      }).success,
    ).toBe(true);
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        chat: { ...chatTurn, tutor: { intent: 'conversation', stepId: 'step-1' } },
      }).success,
    ).toBe(false);
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        messages: [{ role: 'user', content: TUTOR_RESPONSE_TEXT }],
        chat: { ...chatTurn, tutor: responseTurn },
      }).success,
    ).toBe(true);
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        messages: [{ role: 'user', content: 'My private answer' }],
        chat: { ...chatTurn, tutor: responseTurn },
      }).success,
    ).toBe(false);
    expect(TUTOR_RESPONSE_TEXT).toBe('Answer submitted for feedback.');
    for (const tutor of [{ intent: 'conversation' as const }, responseTurn]) {
      expect(
        TaskSubmitRequestSchema.safeParse({
          ...chatSubmit(),
          messages: [{ role: 'user', content: TUTOR_RESPONSE_TEXT }],
          responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          chat: { ...chatTurn, tutor },
        }).success,
        JSON.stringify(tutor),
      ).toBe(false);
    }
    expect(
      TaskSubmitRequestSchema.safeParse({
        ...chatSubmit(),
        responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      }).success,
    ).toBe(true);
  });

  test('rejects chat submissions with custom tools, toolPolicy or workspace', () => {
    const invalid = [
      chatSubmit({ tools: { coreTools: ['learning.present'] } }),
      chatSubmit({ toolPolicy: { preapproved: [], unmatched: 'deny' } }),
      chatSubmit({ workspace: { kind: 'ephemeral' } }),
    ];
    for (const candidate of invalid) {
      expect(TaskSubmitRequestSchema.safeParse(candidate).success).toBe(false);
    }
    expect(
      TaskRequestSchema.safeParse({
        messages: [{ role: 'user', content: 'Hello' }],
        tools: { coreTools: ['web.search'] },
        toolPolicy: { preapproved: [], unmatched: 'deny' },
        workspace: { kind: 'ephemeral' },
      }).success,
    ).toBe(true);
  });

  test('validates bounded tutor effects and forbids effects on stopped assistant messages', () => {
    const modes = ['explain', 'question', 'hint', 'example', 'interview'] as const;
    for (const mode of modes) {
      expect(TutorEffectModeSchema.parse(mode)).toBe(mode);
      const present = {
        kind: 'present' as const,
        stepId: 'step-1',
        revision: 2,
        mode,
        text: 'A bounded explanation.',
        example: 'Worked example.',
        question: 'What happens next?',
        assisted: false,
      };
      expect(TutorEffectSchema.parse(present)).toEqual(present);
      expect(TutorPresentEffectSchema.parse(present)).toEqual(present);
    }
    const effects: TutorEffect[] = [
      { kind: 'program', goal: 'Prepare for a frontend interview' },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'hint',
        text: 'Try ACID.',
        assisted: true,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 3,
        outcome: 'partial',
        rationale: 'Identified atomicity but missed isolation.',
        misconception: 'Conflates atomicity with isolation.',
        assisted: true,
      },
    ];
    for (const effect of effects) {
      expect(TutorEffectSchema.parse(effect)).toEqual(effect);
    }
    expect(TUTOR_PROGRAM_GOAL_MAX_LENGTH).toBe(8000);
    expect(
      TutorPresentEffectSchema.parse({
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: 't'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
        example: 'e'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
        question: 'q'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH),
        assisted: true,
      }).text,
    ).toHaveLength(TUTOR_EFFECT_TEXT_MAX_LENGTH);
    expect(
      TutorAssessmentEffectSchema.parse({
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'incorrect',
        rationale: 'r'.repeat(TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH),
        misconception: 'm'.repeat(TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH),
        assisted: false,
      }).rationale,
    ).toHaveLength(TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH);

    const invalidEffects: unknown[] = [
      { kind: 'program' },
      { kind: 'program', goal: '' },
      { kind: 'program', goal: 'g'.repeat(TUTOR_PROGRAM_GOAL_MAX_LENGTH + 1) },
      { kind: 'program', goal: 'Goal', extra: true },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: '   ',
        assisted: false,
      },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: 'x',
        assisted: false,
        extra: true,
      },
      { kind: 'present', stepId: 'step-1', revision: 0, mode: 'explain', text: 'x' },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: 'x',
        assisted: false,
        example: '',
      },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: 0,
        mode: 'explain',
        text: 'x',
        assisted: false,
        question: 'q'.repeat(TUTOR_EFFECT_TEXT_MAX_LENGTH + 1),
      },
      { kind: 'present', stepId: 'step-1', revision: 0, mode: 'quiz', text: 'x', assisted: false },
      { kind: 'present', stepId: '', revision: 0, mode: 'explain', text: 'x', assisted: false },
      {
        kind: 'present',
        stepId: 'step-1',
        revision: -1,
        mode: 'explain',
        text: 'x',
        assisted: false,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'correct',
        rationale: '',
        assisted: false,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'maybe',
        rationale: 'r',
        assisted: false,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'correct',
        rationale: 'r'.repeat(TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH + 1),
        assisted: false,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'correct',
        rationale: 'r',
        misconception: 'm'.repeat(TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH + 1),
        assisted: false,
      },
      {
        kind: 'assessment',
        stepId: 'step-1',
        revision: 0,
        outcome: 'correct',
        rationale: 'r',
        assisted: false,
        extra: true,
      },
      { kind: 'unknown' },
    ];
    for (const effect of invalidEffects) {
      expect(TutorEffectSchema.safeParse(effect).success).toBe(false);
    }

    const assistant = {
      id: 'assistant-1',
      turnId: 'turn-1',
      seq: 2,
      role: 'assistant' as const,
      text: 'Choose the right isolation level.',
      createdAt: now,
      tutor: {
        kind: 'present' as const,
        stepId: 'step-1',
        revision: 2,
        mode: 'hint' as const,
        text: 'Consider anomalies.',
        assisted: true,
      },
    };
    const parsed: ChatAssistantMessage = ChatAssistantMessageSchema.parse(assistant);
    expect(parsed.tutor).toEqual(assistant.tutor);
    expect(ChatMessageSchema.parse(assistant)).toMatchObject({ tutor: assistant.tutor });
    expect(ChatTextMessageSchema.parse(assistant)).toMatchObject({ tutor: assistant.tutor });
    expect(
      ChatTranscriptEventSchema.safeParse({
        kind: 'append',
        session: sessionSummary,
        messages: [assistant],
      }).success,
    ).toBe(true);

    const stopped = { ...assistant, status: 'stopped' as const };
    expect(ChatAssistantMessageSchema.safeParse(stopped).success).toBe(false);
    expect(ChatMessageSchema.safeParse(stopped).success).toBe(false);
    expect(ChatTextMessageSchema.safeParse(stopped).success).toBe(false);
    expect(
      ChatTranscriptEventSchema.safeParse({
        kind: 'append',
        session: sessionSummary,
        messages: [stopped],
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptEventSchema.safeParse({
        kind: 'append',
        session: sessionSummary,
        messages: [{ ...assistant, role: 'learner', tutor: assistant.tutor }],
      }).success,
    ).toBe(false);
  });

  test('validates tutor program projections, snapshot and events', () => {
    const program = tutorProgram();
    expect(TutorProgramSchema.parse(program)).toEqual(program);
    for (const status of [
      'queued',
      'running',
      'ready',
      'failed',
      'cancelled',
      'applied',
      'rejected',
    ]) {
      expect(TutorProgramSchema.safeParse({ ...program, status }).success).toBe(true);
    }
    for (const invalid of [
      { ...program, status: 'pending' },
      { ...program, sessionId: '' },
      { ...program, messageId: 'offer\n' },
      { ...program, generationId: 'g'.repeat(129) },
      { ...program, updatedAt: 'not-a-date' },
      { ...program, extra: true },
    ]) {
      expect(TutorProgramSchema.safeParse(invalid).success).toBe(false);
    }

    const snapshot: ChatTranscriptSnapshot = {
      session: sessionSummary,
      messages: [messages[0]!, messages[1]!],
      program,
      hasOlder: false,
    };
    expect(ChatTranscriptSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({
        ...snapshot,
        program: { ...program, sessionId: 'other-session' },
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptSnapshotSchema.safeParse({ ...snapshot, program: { ...program, extra: true } })
        .success,
    ).toBe(false);

    const event: ChatTranscriptEvent = {
      kind: 'program',
      session: sessionSummary,
      program,
    };
    expect(ChatTranscriptEventSchema.parse(event)).toEqual(event);
    expect(
      ChatTranscriptEventSchema.safeParse({
        ...event,
        program: { ...program, sessionId: 'other-session' },
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptEventSchema.safeParse({
        ...event,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      ChatTranscriptEventSchema.safeParse({
        kind: 'append',
        session: sessionSummary,
        messages: messages,
        program,
      }).success,
    ).toBe(false);
  });

  test('validates tutor program actions, access and review responses strictly', () => {
    const base = { sessionId: 'session-1', messageId: 'offer-1' };
    const actions: TutorProgramAction[] = [
      { ...base, kind: 'generate' },
      { ...base, kind: 'review', generationId: 'generation-1' },
      { ...base, kind: 'reject', generationId: 'generation-1' },
      { ...base, kind: 'cancel', generationId: 'generation-1' },
      { ...base, kind: 'apply', generationId: 'generation-1', reviewToken: 'token-1' },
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
      expect(TutorProgramActionSchema.parse(action)).toEqual(action);
    }
    const invalidActions: unknown[] = [
      { ...base, kind: 'generate', generationId: 'generation-1' },
      { ...base, kind: 'generate', extra: true },
      { ...base, kind: 'review' },
      { ...base, kind: 'review', generationId: '' },
      { ...base, kind: 'review', generationId: 'g\n' },
      { ...base, kind: 'apply', generationId: 'generation-1' },
      { ...base, kind: 'apply', generationId: 'generation-1', reviewToken: '   ' },
      {
        ...base,
        kind: 'apply',
        generationId: 'generation-1',
        reviewToken: 't'.repeat(TUTOR_REVIEW_TOKEN_MAX_LENGTH + 1),
      },
      { ...base, kind: 'apply', generationId: 'generation-1', reviewToken: 'token\u0000' },
      { ...base, kind: 'revise', generationId: 'generation-1', instruction: 'x' },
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
      {
        ...base,
        kind: 'revise',
        generationId: 'generation-1',
        instruction: 'x',
        operationId: 'op-1',
        extra: true,
      },
      { ...base, kind: 'retry', generationId: 'generation-1' },
      { ...base, kind: 'retry', operationId: 'retry-op-1' },
      { ...base, kind: 'retry', generationId: '', operationId: 'retry-op-1' },
      { ...base, kind: 'retry', generationId: 'generation-1', operationId: '   ' },
      {
        ...base,
        kind: 'retry',
        generationId: 'generation-1',
        operationId: 'retry-op-1',
        extra: true,
      },
      { sessionId: '', messageId: 'offer-1', kind: 'generate' },
      { sessionId: 'session-1', messageId: 'offer\n', kind: 'generate' },
      { sessionId: 'session-1', kind: 'generate' },
      { kind: 'generate' },
      { ...base, kind: 'unknown' },
      null,
    ];
    for (const action of invalidActions) {
      expect(TutorProgramActionSchema.safeParse(action).success).toBe(false);
    }

    const access: TutorAccess = {
      enabled: true,
      available: false,
      reason: 'Provider cannot isolate tools.',
    };
    expect(TutorAccessSchema.parse(access)).toEqual(access);
    expect(TutorAccessSchema.parse({ enabled: false, available: false })).toEqual({
      enabled: false,
      available: false,
    });
    for (const invalid of [
      { enabled: true },
      { enabled: true, available: false, extra: true },
      { enabled: true, available: false, reason: '' },
      { enabled: true, available: false, reason: 'r'.repeat(LLM_DIAGNOSTIC_MAX_LENGTH + 1) },
      { enabled: 'yes', available: false },
    ]) {
      expect(TutorAccessSchema.safeParse(invalid).success).toBe(false);
    }
    expect(GetTutorAccessArgsSchema.parse({ modelId: encodedModelId })).toEqual({
      modelId: encodedModelId,
    });
    expect(SetTutorAccessArgsSchema.parse({ modelId: encodedModelId, enabled: true })).toEqual({
      modelId: encodedModelId,
      enabled: true,
    });
    for (const invalid of [
      { modelId: 'not-a-route' },
      { modelId: '' },
      { modelId: encodedModelId, extra: true },
      { modelId: encodedModelId, enabled: 'yes' },
      {},
    ]) {
      expect(GetTutorAccessArgsSchema.safeParse(invalid).success).toBe(false);
    }
    expect(SetTutorAccessArgsSchema.safeParse({ modelId: encodedModelId }).success).toBe(false);
    expect(
      SetTutorAccessArgsSchema.safeParse({ modelId: encodedModelId, enabled: true, extra: true })
        .success,
    ).toBe(false);

    const review: TutorProgramReview = {
      program: tutorProgram(),
      record: programRecord(),
      reviewToken: 'review-token-1',
    };
    expect(TutorProgramReviewSchema.parse(review)).toEqual(review);
    expect(
      TutorProgramReviewSchema.parse({ program: tutorProgram(), record: programRecord() }),
    ).toEqual({
      program: tutorProgram(),
      record: programRecord(),
    });
    for (const invalid of [
      { ...review, program: { ...tutorProgram(), generationId: 'other-generation' } },
      { ...review, record: { ...programRecord(), id: 'other-generation' } },
      { ...review, record: { ...programRecord(), extra: true } },
      { ...review, record: { ...programRecord(), status: 'pending' } },
      { ...review, reviewToken: '' },
      { ...review, reviewToken: 't'.repeat(TUTOR_REVIEW_TOKEN_MAX_LENGTH + 1) },
      { ...review, extra: true },
      { program: tutorProgram() },
    ]) {
      expect(TutorProgramReviewSchema.safeParse(invalid).success).toBe(false);
    }
    expect(decodeEncodedRouteId(encodedModelId)).toEqual({
      configId: 'provider/a b',
      model: 'org/model:latest',
    });
    expect(decodeEncodedRouteId('not-a-route')).toBeNull();
  });
});
