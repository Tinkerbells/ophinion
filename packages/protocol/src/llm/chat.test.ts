import { describe, expect, expectTypeOf, test } from 'vitest';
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
  TaskCancelRequestSchema,
  TaskRecordSchema,
  TaskRequestSchema,
  TaskSubmitRequestSchema,
  llmSyncResources,
} from './index.js';
import type {
  ChatMessage,
  ChatSessionSummary,
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatSessionsSyncArgs,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTranscriptSyncArgs,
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

const messages: ChatMessage[] = [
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
