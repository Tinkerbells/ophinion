import { expect, test } from 'vitest';
import {
  PROGRAM_DIAGNOSTIC_CODES,
  programDocumentDigest,
  type ProgramDocument,
} from '@ophinion/program';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import type {
  ChatMessage,
  ChatTranscriptSnapshot,
  JsonValue,
  TaskMessage,
  TaskRecord,
  TaskSubmitRequest,
  TaskSubmitResponse,
  TaskUsage,
} from '@ophinion/protocol/llm';
import { LLM_MESSAGE_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import type { ProgramGenerationRecord, ProgramGenerationRequest } from '@ophinion/protocol/program';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { SyncDomainError } from '../sync/index.js';
import { ChatStoreError } from './chat-store.js';
import { GatewayError } from './errors.js';
import {
  ProgramGenerationService,
  type ProgramGenerationChatPort,
  type ProgramGenerationGatewayPort,
  type ProgramGenerationLearningPort,
} from './program-generation.js';
import { programGenerationsModule } from './program-generation-schema.js';
import { chatSessionsModule } from './chat-schema.js';

const SECRET = 'super-secret-value';
const START = Date.UTC(2026, 11, 26, 12, 0, 0);

const DOCUMENT: ProgramDocument = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    {
      id: 'javascript-scope',
      title: 'Lexical scope',
      description: 'Explain how closures capture bindings.',
      topic: 'javascript',
      prerequisites: [],
    },
    {
      id: 'javascript-closures',
      title: 'Closures',
      topic: 'javascript',
      prerequisites: ['javascript-scope'],
    },
  ],
};

const INVALID_DOCUMENT = {
  schemaVersion: 1,
  program: 'broken-program',
  concepts: [
    {
      id: 'closures',
      title: 'Closures',
      topic: 'javascript',
      prerequisites: ['missing'],
    },
  ],
};

function usage(): TaskUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    costKnown: false,
  };
}

function emptyConcept(
  id: string,
  overrides: Partial<LearningConceptView> = {},
): LearningConceptView {
  return {
    id,
    title: id,
    topic: 'general',
    prerequisites: [],
    mastery: 'unseen',
    masterySource: null,
    stage: 0,
    intervalDays: 0,
    dueAt: null,
    needsReexplanation: false,
    attemptCount: 0,
    lastAttemptAt: null,
    lastOutcome: null,
    unlocked: true,
    unmetPrerequisites: [],
    ...overrides,
  };
}

function chatSnapshot(
  sessionId: string,
  messages: ChatMessage[],
  overrides: { title?: string; goal?: string } = {},
): ChatTranscriptSnapshot {
  const createdAt = new Date(START).toISOString();
  return {
    session: {
      id: sessionId,
      title: overrides.title ?? 'Session',
      goal: overrides.goal,
      modelId: 'cfg/model',
      createdAt,
      updatedAt: createdAt,
      lastActivityAt: createdAt,
      busy: false,
    },
    messages,
    hasOlder: false,
  };
}

interface HarnessOptions {
  concepts?: LearningConceptView[];
  commit?: (
    intent: unknown,
  ) => Promise<
    { status: 'accepted'; syncId: number } | { status: 'rejected'; error: SyncDomainError }
  >;
}

interface Harness {
  db: DaemonDatabase;
  service: ProgramGenerationService;
  tasks: Map<string, TaskRecord>;
  sessions: Map<string, ChatTranscriptSnapshot>;
  submitCalls: Array<{ callerId: string; request: TaskSubmitRequest }>;
  commitCalls: unknown[];
  errors: Array<{ error: unknown; context: string }>;
  concepts: LearningConceptView[];
  clock: { value: number };
  advance(ms?: number): void;
  setSubmitOverride(
    override:
      | ((
          callerId: string,
          request: TaskSubmitRequest,
        ) => Promise<TaskSubmitResponse> | TaskSubmitResponse)
      | undefined,
  ): void;
  succeedTask(taskId: string, document: unknown, options?: { structured?: boolean }): void;
  failTask(taskId: string, error: TaskRecord['error']): void;
  cancelTaskDirect(taskId: string): void;
  row(generationId: string): Record<string, unknown> | undefined;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const db = await openDaemonDatabase({
    path: ':memory:',
    modules: [chatSessionsModule, programGenerationsModule],
  });
  const tasks = new Map<string, TaskRecord>();
  const sessions = new Map<string, ChatTranscriptSnapshot>();
  const submitCalls: Array<{ callerId: string; request: TaskSubmitRequest }> = [];
  const commitCalls: unknown[] = [];
  const errors: Array<{ error: unknown; context: string }> = [];
  const concepts = [...(options.concepts ?? [])];
  const clock = { value: START };
  let taskCounter = 1;
  let generationCounter = 1;
  let submitOverride:
    | ((
        callerId: string,
        request: TaskSubmitRequest,
      ) => Promise<TaskSubmitResponse> | TaskSubmitResponse)
    | undefined;

  const gateway: ProgramGenerationGatewayPort = {
    async submitTask(callerId, request) {
      submitCalls.push({
        callerId,
        request: {
          ...request,
          messages: request.messages.map((message) => ({ ...message })),
        },
      });
      if (submitOverride !== undefined) return await submitOverride(callerId, request);
      const id = `task-${taskCounter}`;
      taskCounter += 1;
      const nowIso = new Date(clock.value).toISOString();
      const record: TaskRecord = {
        id,
        callerId,
        idempotencyKey: request.idempotencyKey,
        payloadHash: 'hash',
        purpose: request.purpose,
        request: { ...request } as TaskRecord['request'],
        routeSnapshot: {
          configId: request.route?.configId ?? 'cfg',
          providerType: 'test-provider',
          model: request.route?.model ?? 'model',
          toolPolicy: { preapproved: [], unmatched: 'deny' },
          fallbacks: [],
        },
        budget: request.budget,
        deadlineAt: request.deadlineAt,
        status: 'queued',
        attempts: 0,
        createdAt: nowIso,
        result: null,
        error: null,
        usage: null,
        toolCalls: { total: 0, events: [] },
        permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
        workspaceId: null,
        schemaVersion: 1,
      };
      tasks.set(id, record);
      return { taskId: id, status: 'queued', deduplicated: false };
    },
    async getTask(callerId, taskId) {
      const record = tasks.get(taskId);
      if (!record || record.callerId !== callerId) {
        throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
      }
      return structuredClone(record);
    },
    async cancelTask(callerId, taskId) {
      const record = tasks.get(taskId);
      if (!record || record.callerId !== callerId) {
        throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
      }
      const next: TaskRecord = {
        ...record,
        status: 'cancelled',
        finishedAt: new Date(clock.value).toISOString(),
      };
      tasks.set(taskId, next);
      return { taskId, status: 'cancelled', cancelled: true };
    },
    taskStore: { list: () => [...tasks.values()] },
  };

  const chat: ProgramGenerationChatPort = {
    list: () => ({
      sessions: [...sessions.values()].map((snapshot) => snapshot.session),
      hasOlder: false,
    }),
    transcript: (sessionId) => {
      const snapshot = sessions.get(sessionId);
      if (!snapshot) throw new ChatStoreError('not_found', 'Chat session not found.');
      return snapshot;
    },
    taskContent: {
      redactText: (text) => text.split(SECRET).join('[redacted]'),
    },
  };

  const learning: ProgramGenerationLearningPort = {
    conceptViews: () => concepts,
    commitProgramIntent: async (intent) => {
      commitCalls.push(intent);
      if (options.commit) return await options.commit(intent);
      return { status: 'accepted', syncId: 1 };
    },
  };

  const service = new ProgramGenerationService({
    database: db,
    gateway,
    chat,
    learning,
    now: () => clock.value,
    idFactory: () => `gen-${generationCounter++}`,
    reportError: (error, context) => errors.push({ error, context }),
  });

  const harness: Harness = {
    db,
    service,
    tasks,
    sessions,
    submitCalls,
    commitCalls,
    errors,
    concepts,
    clock,
    advance(ms = 1000) {
      clock.value += ms;
    },
    setSubmitOverride(override) {
      submitOverride = override;
    },
    succeedTask(taskId, document, taskOptions = {}) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      const text = JSON.stringify(document);
      tasks.set(taskId, {
        ...task,
        status: 'succeeded',
        finishedAt: new Date(clock.value).toISOString(),
        result: {
          text,
          ...(taskOptions.structured === false
            ? {}
            : { structured: document as unknown as JsonValue }),
          usage: usage(),
        },
        error: null,
      });
    },
    failTask(taskId, error) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'failed',
        finishedAt: new Date(clock.value).toISOString(),
        error,
      });
    },
    cancelTaskDirect(taskId) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'cancelled',
        finishedAt: new Date(clock.value).toISOString(),
      });
    },
    row(generationId) {
      return db.read((sql) =>
        sql.get<Record<string, unknown>>(
          'SELECT * FROM program_generations WHERE id = ?',
          generationId,
        ),
      );
    },
  };
  return harness;
}

function goalRequest(overrides: Partial<ProgramGenerationRequest> = {}): ProgramGenerationRequest {
  return {
    source: { kind: 'goal', text: 'Prepare for a frontend interview' },
    idempotencyKey: 'generation-key-1',
    ...overrides,
  };
}

function messageTexts(messages: readonly TaskMessage[]): string {
  return messages.map((message) => message.content).join('\n');
}

async function expectGatewayError(
  promise: Promise<unknown>,
  expected: { code: string; message?: string; domainCode?: string },
): Promise<GatewayError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GatewayError);
  const gatewayError = caught as GatewayError;
  expect(gatewayError.code).toBe(expected.code);
  if (expected.message !== undefined) expect(gatewayError.message).toBe(expected.message);
  if (expected.domainCode !== undefined) expect(gatewayError.domainCode).toBe(expected.domainCode);
  return gatewayError;
}

test('submits bounded goal, material and chat requests with redacted prompts and safe records', async () => {
  const h = await createHarness();
  try {
    const goal = await h.service.submit(
      'local',
      goalRequest({
        source: { kind: 'goal', text: `Learn ${SECRET} frontend topics` },
        instruction: `Focus on ${SECRET} examples`,
        route: { configId: 'cfg-1', model: 'model-a', reasoningLevel: 'high' },
        budget: { maxWallMs: 60_000 },
        deadlineAt: new Date(START + 60_000).toISOString(),
      }),
    );
    expect(goal).toMatchObject({
      id: 'gen-1',
      source: { kind: 'goal' },
      status: 'queued',
      attempts: 1,
      maxAttempts: 2,
      taskId: 'task-1',
    });
    expect(goal.instruction).toBe('Focus on [redacted] examples');
    expect(goal).not.toHaveProperty('document');
    const row = h.row('gen-1');
    expect(row).toMatchObject({
      caller_id: 'local',
      idempotency_key: 'generation-key-1',
      source_kind: 'goal',
      chat_session_id: null,
      source_title: null,
      status: 'queued',
      task_id: 'task-1',
      attempts: 1,
      max_attempts: 2,
    });
    expect(JSON.stringify(row)).not.toContain('Learn');
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(h.submitCalls).toHaveLength(1);
    const taskRequest = h.submitCalls[0]!.request;
    expect(taskRequest).toMatchObject({
      purpose: 'program-generation',
      idempotencyKey: 'program-generation:gen-1:0',
      route: { configId: 'cfg-1', model: 'model-a', reasoningLevel: 'high' },
      budget: { maxWallMs: 60_000 },
      deadlineAt: new Date(START + 60_000).toISOString(),
    });
    expect(taskRequest.requiredCapabilities).toBeUndefined();
    expect(taskRequest.tools).toBeUndefined();
    expect(taskRequest.toolPolicy).toBeUndefined();
    expect(taskRequest.workspace).toBeUndefined();
    expect(taskRequest.responseSchema).toBeDefined();
    expect(taskRequest.messages[0]?.role).toBe('system');
    const taskText = messageTexts(taskRequest.messages);
    expect(taskText).toContain('[redacted]');
    expect(taskText).not.toContain(SECRET);
    expect(taskText).toContain('Learn [redacted] frontend topics');
    expect(taskText).toContain('Additional instructions from the learner:');
    expect(
      taskRequest.messages.every((message) => message.content.length <= LLM_MESSAGE_MAX_LENGTH),
    ).toBe(true);

    const material = await h.service.submit(
      'local',
      goalRequest({
        source: { kind: 'material', title: `Notes ${SECRET}`, text: `Material ${SECRET} content` },
        idempotencyKey: 'material-key',
      }),
    );
    expect(material.source).toEqual({ kind: 'material', title: 'Notes [redacted]' });
    expect(material.instruction).toBeUndefined();
    expect(h.row('gen-2')).toMatchObject({
      source_kind: 'material',
      source_title: 'Notes [redacted]',
      chat_session_id: null,
    });
    expect(JSON.stringify(h.row('gen-2'))).not.toContain(SECRET);
    const materialTask = h.submitCalls[1]!.request;
    expect(materialTask.idempotencyKey).toBe('program-generation:gen-2:0');
    expect(materialTask.budget).toEqual({ maxWallMs: 120_000 });
    expect(Date.parse(materialTask.deadlineAt)).toBe(START + 120_000);
    expect(messageTexts(materialTask.messages)).toContain('Title: Notes [redacted]');
    expect(messageTexts(materialTask.messages)).not.toContain(SECRET);

    const createdAt = new Date(START).toISOString();
    h.sessions.set(
      'session-1',
      chatSnapshot(
        'session-1',
        [
          { id: 'm1', turnId: 't1', seq: 1, role: 'learner', text: `Old ${SECRET}`, createdAt },
          {
            id: 'm2',
            turnId: 't1',
            seq: 2,
            role: 'assistant',
            text: 'Stopped answer should be skipped',
            status: 'stopped',
            createdAt,
          },
          { id: 'm3', turnId: 't2', seq: 3, role: 'assistant', text: '   ', createdAt },
          {
            id: 'm4',
            turnId: 't2',
            seq: 4,
            role: 'learner',
            text: `Latest question ${SECRET}`,
            createdAt,
          },
          {
            id: 'm5',
            turnId: 's1',
            seq: 5,
            role: 'study',
            text: 'Private diagnostic',
            createdAt,
            step: {
              id: 's1',
              sessionId: 'session-1',
              conceptId: 'c1',
              conceptVersion: 'v1',
              title: 'Private diagnostic',
              topic: 'general',
              prompt: 'Private diagnostic prompt',
              mode: 'diagnostic',
              reason: 'diagnostic',
              phase: 'awaiting_assessment',
              revision: 1,
              answer: 'Private diagnostic answer',
              revealed: false,
            },
          },
        ],
        { title: `Session ${SECRET}`, goal: `Goal ${SECRET}` },
      ),
    );
    const chatGeneration = await h.service.submit(
      'local',
      goalRequest({ source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'chat-key' }),
    );
    expect(chatGeneration.source).toEqual({ kind: 'chat', chatSessionId: 'session-1' });
    expect(h.row('gen-3')).toMatchObject({
      source_kind: 'chat',
      chat_session_id: 'session-1',
      source_title: null,
    });
    const chatTask = h.submitCalls[2]!.request;
    const chatText = messageTexts(chatTask.messages);
    expect(chatText).toContain('Session title: Session [redacted]');
    expect(chatText).toContain('Session goal: Goal [redacted]');
    expect(chatText).toContain('User: Latest question [redacted]');
    expect(chatText).toContain('User: Old [redacted]');
    expect(chatText).not.toContain('Stopped answer');
    expect(chatText).not.toContain('Private diagnostic');
    expect(chatText).not.toContain(SECRET);
  } finally {
    h.db.close();
  }
});

test('rejects invalid requests, missing chat sessions and non-future deadlines before queueing', async () => {
  const h = await createHarness();
  try {
    await expectGatewayError(h.service.submit('local', { idempotencyKey: 'k' } as never), {
      code: 'invalid_request',
    });
    await expectGatewayError(
      h.service.submit('local', {
        ...goalRequest(),
        unexpected: true,
      } as never),
      { code: 'invalid_request' },
    );
    await expectGatewayError(h.service.submit('local', goalRequest({ instruction: '   ' })), {
      code: 'invalid_request',
    });
    await expectGatewayError(
      h.service.submit(
        'local',
        goalRequest({ deadlineAt: new Date(START - 1).toISOString(), idempotencyKey: 'past' }),
      ),
      { code: 'invalid_request' },
    );
    await expectGatewayError(
      h.service.submit(
        'local',
        goalRequest({
          source: { kind: 'chat', sessionId: 'missing' },
          idempotencyKey: 'missing-chat',
        }),
      ),
      { code: 'not_found' },
    );
    const count = h.db.read((sql) =>
      sql.get<{ count: number }>('SELECT count(*) AS count FROM program_generations'),
    );
    expect(count?.count).toBe(0);
    expect(h.submitCalls).toEqual([]);
  } finally {
    h.db.close();
  }
});

test('bounds graph and chat context and avoids lone surrogate truncation', async () => {
  const concepts: LearningConceptView[] = [];
  for (let index = 0; index < 160; index += 1) {
    concepts.push(
      emptyConcept(`concept-${index}`, {
        title: `Concept ${index} ${'x'.repeat(200)}`,
        topic: 'javascript',
        prerequisites: index === 0 ? [] : [`concept-${index - 1}`],
      }),
    );
  }
  const h = await createHarness({ concepts });
  try {
    const createdAt = new Date(START).toISOString();
    const messages: ChatMessage[] = [];
    for (let index = 0; index < 40; index += 1) {
      messages.push({
        id: `m-${index}`,
        turnId: `t-${index}`,
        seq: index + 1,
        role: index % 2 === 0 ? 'learner' : 'assistant',
        text: `message-${index}-${'y'.repeat(1000)}`,
        createdAt,
      });
    }
    h.sessions.set('long-session', chatSnapshot('long-session', messages));
    const materialText = `material ${'\u{1f600}'.repeat(4000)} end`;
    await h.service.submit(
      'local',
      goalRequest({
        source: { kind: 'material', text: materialText },
        idempotencyKey: 'bounded-key',
      }),
    );
    const task = h.submitCalls[0]!.request;
    expect(task.messages.every((message) => message.content.length <= LLM_MESSAGE_MAX_LENGTH)).toBe(
      true,
    );
    const graphMessage = task.messages[1]!.content;
    expect(graphMessage).toContain('additional concepts omitted');
    expect(graphMessage.length).toBeLessThanOrEqual(13_000);
    const sourceMessage = task.messages[2]!.content;
    expect(sourceMessage.length).toBeLessThanOrEqual(24_000);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(sourceMessage.slice(0, -1))).toBe(false);

    await h.service.submit(
      'local',
      goalRequest({
        source: { kind: 'chat', sessionId: 'long-session' },
        idempotencyKey: 'long-chat',
      }),
    );
    const chatTask = h.submitCalls[1]!.request;
    const chatMessage = chatTask.messages[2]!.content;
    expect(chatMessage).toContain('message-39');
    expect(chatMessage.length).toBeLessThanOrEqual(24_000);
    expect(
      chatTask.messages.every((message) => message.content.length <= LLM_MESSAGE_MAX_LENGTH),
    ).toBe(true);
  } finally {
    h.db.close();
  }
});

test('idempotent replay returns the same record and conflicting payload fails without a second task', async () => {
  const h = await createHarness();
  try {
    const request = goalRequest();
    const first = await h.service.submit('local', request);
    h.advance();
    const replay = await h.service.submit('local', request);
    expect(replay.id).toBe(first.id);
    expect(replay.taskId).toBe(first.taskId);
    expect(h.submitCalls).toHaveLength(1);

    await expectGatewayError(
      h.service.submit('local', { ...request, instruction: 'Different instruction' }),
      { code: 'conflict' },
    );
    expect(h.submitCalls).toHaveLength(1);
    expect(h.row(first.id)).toMatchObject({
      instruction: null,
      idempotency_key: 'generation-key-1',
    });

    const otherCaller = await h.service.submit('caller-2', request);
    expect(otherCaller.id).not.toBe(first.id);
    expect(h.submitCalls).toHaveLength(2);
    expect(h.submitCalls[1]?.callerId).toBe('caller-2');
  } finally {
    h.db.close();
  }
});

test('submission failures persist a safe failed record and replays return it without resubmitting', async () => {
  const h = await createHarness();
  try {
    h.setSubmitOverride(() => {
      throw new GatewayError({
        code: 'provider_not_configured',
        message: `No provider configured ${SECRET}`,
        retryable: true,
      });
    });
    const request = goalRequest({ instruction: `use ${SECRET}` });
    const error = await expectGatewayError(h.service.submit('local', request), {
      code: 'provider_not_configured',
    });
    expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain(SECRET);
    expect(error.retryable).toBe(true);
    expect(h.submitCalls).toHaveLength(1);
    const row = h.row('gen-1');
    expect(row).toMatchObject({
      status: 'failed',
      task_id: null,
      attempts: 0,
      error_code: 'provider_not_configured',
      error_retryable: 1,
    });
    expect(String(row?.error_message)).toContain('[redacted]');
    expect(String(row?.error_message)).not.toContain(SECRET);
    expect(row?.finished_at).toBeTypeOf('number');

    const replay = await h.service.submit('local', request);
    expect(replay).toMatchObject({
      id: 'gen-1',
      status: 'failed',
      attempts: 0,
      error: { code: 'provider_not_configured', retryable: true },
    });
    expect(replay.error?.message).toContain('[redacted]');
    expect(h.submitCalls).toHaveLength(1);
  } finally {
    h.db.close();
  }
});

test('reconciles structured and text successes into ready records with live diffs', async () => {
  const h = await createHarness({
    concepts: [
      emptyConcept('javascript-scope', {
        title: 'Scope',
        topic: 'javascript',
      }),
      emptyConcept('existing-extra', { title: 'Unlisted', topic: 'javascript' }),
    ],
  });
  try {
    const started = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'success-structured' }),
    );
    expect(started.status).toBe('queued');
    h.succeedTask(started.taskId!, DOCUMENT);
    const ready = await h.service.get('local', started.id);
    expect(ready).toMatchObject({
      id: started.id,
      status: 'ready',
      attempts: 1,
      digest: programDocumentDigest(DOCUMENT),
      document: DOCUMENT,
      diff: {
        summary: { created: 1, updated: 1, unchanged: 0, prerequisitesChanged: 1 },
      },
    });
    expect(ready.error).toBeUndefined();
    expect(ready.diagnostics).toBeUndefined();
    expect(ready.finishedAt).toBe(new Date(START).toISOString());

    const textStarted = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'success-text' }),
    );
    h.succeedTask(textStarted.taskId!, DOCUMENT, { structured: false });
    const textReady = await h.service.get('local', textStarted.id);
    expect(textReady.status).toBe('ready');
    expect(textReady.document).toEqual(DOCUMENT);
    expect(textReady.diff?.summary.created).toBe(1);
  } finally {
    h.db.close();
  }
});

test('invalid output gets one bounded repair task and succeeds when repaired', async () => {
  const h = await createHarness();
  try {
    const started = await h.service.submit(
      'local',
      goalRequest({
        route: { configId: 'cfg-1', model: 'model-a' },
        budget: { maxWallMs: 60_000 },
        deadlineAt: new Date(START + 60_000).toISOString(),
        idempotencyKey: 'repair-success',
      }),
    );
    h.succeedTask(started.taskId!, INVALID_DOCUMENT);
    h.advance(10_000);
    const repairing = await h.service.get('local', started.id);
    expect(repairing).toMatchObject({
      id: started.id,
      status: 'queued',
      attempts: 2,
      maxAttempts: 2,
    });
    expect(repairing.taskId).not.toBe(started.taskId);
    expect(repairing.diagnostics?.length).toBeGreaterThan(0);
    expect(repairing.diagnostics?.[0]).toMatchObject({
      code: PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite,
    });
    expect(h.submitCalls).toHaveLength(2);
    const repairRequest = h.submitCalls[1]!.request;
    expect(repairRequest.idempotencyKey).toBe(`program-generation:${started.id}:1`);
    expect(repairRequest.deadlineAt).toBe(new Date(START + 60_000).toISOString());
    expect(repairRequest.route).toEqual({ configId: 'cfg-1', model: 'model-a' });
    const remaining = START + 60_000 - (START + 10_000);
    expect(repairRequest.budget.maxWallMs).toBeLessThanOrEqual(remaining);
    expect(repairRequest.budget.maxWallMs).toBeGreaterThanOrEqual(1);
    expect(repairRequest.messages.at(-2)).toMatchObject({ role: 'assistant' });
    expect(repairRequest.messages.at(-1)).toMatchObject({ role: 'user' });
    expect(repairRequest.messages.at(-1)?.content).toContain('Diagnostics:');
    expect(repairRequest.messages.length).toBeGreaterThan(
      h.submitCalls[0]!.request.messages.length,
    );

    h.succeedTask(repairing.taskId!, DOCUMENT);
    const ready = await h.service.get('local', started.id);
    expect(ready).toMatchObject({
      status: 'ready',
      attempts: 2,
      document: DOCUMENT,
      digest: programDocumentDigest(DOCUMENT),
    });
    expect(ready.diagnostics).toBeUndefined();
    expect(ready.error).toBeUndefined();
  } finally {
    h.db.close();
  }
});

test('exhausted invalid output fails with program_invalid_output and bounded diagnostics', async () => {
  const h = await createHarness();
  try {
    const started = await h.service.submit('local', goalRequest({ idempotencyKey: 'repair-fail' }));
    h.succeedTask(started.taskId!, INVALID_DOCUMENT);
    const repair = await h.service.get('local', started.id);
    expect(repair.attempts).toBe(2);
    h.succeedTask(repair.taskId!, INVALID_DOCUMENT);
    const failed = await h.service.get('local', started.id);
    expect(failed).toMatchObject({
      status: 'failed',
      attempts: 2,
      error: {
        code: 'program_invalid_output',
        message: 'Generated program did not pass validation after repair',
        retryable: false,
      },
    });
    expect(failed.document).toBeUndefined();
    expect(failed.diagnostics?.length).toBeGreaterThan(0);
    expect(failed.diagnostics?.length).toBeLessThanOrEqual(100);
  } finally {
    h.db.close();
  }
});

test('repair respects expired deadlines and maps repair submission failures', async () => {
  const h = await createHarness();
  try {
    const deadline = new Date(START + 5_000).toISOString();
    const started = await h.service.submit(
      'local',
      goalRequest({ deadlineAt: deadline, idempotencyKey: 'expired-repair' }),
    );
    const task = h.tasks.get(started.taskId!)!;
    h.tasks.set(task.id, { ...task, deadlineAt: new Date(START - 1).toISOString() });
    h.succeedTask(started.taskId!, INVALID_DOCUMENT);
    const timeout = await h.service.get('local', started.id);
    expect(timeout).toMatchObject({
      status: 'failed',
      error: { code: 'llm_timeout', retryable: false },
    });
    expect(timeout.diagnostics?.length).toBeGreaterThan(0);
    expect(h.submitCalls).toHaveLength(1);

    const second = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'repair-submit-fail' }),
    );
    h.succeedTask(second.taskId!, INVALID_DOCUMENT);
    h.setSubmitOverride(() => {
      throw new GatewayError({
        code: 'llm_unavailable',
        message: 'Provider down',
        retryable: true,
      });
    });
    const failed = await h.service.get('local', second.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: { code: 'llm_unavailable', message: 'Provider down', retryable: true },
    });
    expect(failed.diagnostics?.length).toBeGreaterThan(0);
    expect(h.submitCalls).toHaveLength(3);
  } finally {
    h.db.close();
  }
});

test('maps task failure, cancellation, missing tasks and cancel transitions', async () => {
  const h = await createHarness();
  try {
    const failedStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'task-failed' }),
    );
    h.failTask(failedStart.taskId!, {
      code: 'llm_timeout',
      message: `Timed out ${SECRET} ${'z'.repeat(2000)}`,
      retryable: true,
    });
    const failed = await h.service.get('local', failedStart.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: { code: 'llm_timeout', retryable: true },
    });
    expect(failed.error?.message.length).toBeLessThanOrEqual(1024);
    expect(failed.error?.message).toContain('[redacted]');
    expect(failed.error?.message).not.toContain(SECRET);

    const cancelledStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'task-cancelled' }),
    );
    h.cancelTaskDirect(cancelledStart.taskId!);
    const cancelled = await h.service.get('local', cancelledStart.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.finishedAt).toBe(new Date(START).toISOString());
    await expectGatewayError(h.service.cancel('local', cancelledStart.id), { code: 'conflict' });
    await expectGatewayError(h.service.cancel('local', 'missing'), { code: 'not_found' });
    await expectGatewayError(h.service.get('other-caller', cancelledStart.id), {
      code: 'not_found',
    });

    const missingStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'task-missing' }),
    );
    h.tasks.delete(missingStart.taskId!);
    const missing = await h.service.get('local', missingStart.id);
    expect(missing).toMatchObject({
      status: 'failed',
      error: { code: 'program_generation_task_missing', retryable: false },
    });

    const active = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'cancel-active' }),
    );
    const cancelling = await h.service.cancel('local', active.id);
    expect(cancelling).toMatchObject({ status: 'cancelled' });
    expect(cancelling.finishedAt).toBe(new Date(START).toISOString());
    expect(h.tasks.get(active.taskId!)?.status).toBe('cancelled');

    const noTaskStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'cancel-missing-task' }),
    );
    h.tasks.delete(noTaskStart.taskId!);
    await expectGatewayError(h.service.cancel('local', noTaskStart.id), { code: 'conflict' });

    const interruptedStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'cancel-interrupted' }),
    );
    h.tasks.delete(interruptedStart.taskId!);
    h.db.write((sql) =>
      sql.run(
        "UPDATE program_generations SET task_id = NULL, attempts = 0, status = 'queued' WHERE id = ?",
        interruptedStart.id,
      ),
    );
    const cancelledInterrupted = await h.service.cancel('local', interruptedStart.id);
    expect(cancelledInterrupted.status).toBe('cancelled');
  } finally {
    h.db.close();
  }
});

test('apply stores the pre-apply diff, returns idempotent duplicates and keeps ready on refusal', async () => {
  const harnessRef: { current?: Harness } = {};
  let commitBehaviour: (
    intent: unknown,
  ) => Promise<
    { status: 'accepted'; syncId: number } | { status: 'rejected'; error: SyncDomainError }
  > = async (intent) => {
    const payload = intent as { kind: string; document: ProgramDocument };
    expect(payload.kind).toBe('applyProgram');
    const next = payload.document.concepts.map((concept) =>
      emptyConcept(concept.id, {
        title: concept.title,
        ...(concept.description !== undefined ? { description: concept.description } : {}),
        topic: concept.topic,
        prerequisites: [...concept.prerequisites],
      }),
    );
    const active = harnessRef.current;
    if (!active) throw new Error('harness missing');
    active.concepts.splice(0, active.concepts.length, ...next);
    return { status: 'accepted', syncId: 7 };
  };
  const h = await createHarness({
    concepts: [
      emptyConcept('javascript-scope', { title: 'Old scope', topic: 'javascript' }),
      emptyConcept('unrelated', { title: 'Unrelated', topic: 'other' }),
    ],
    commit: (intent) => commitBehaviour(intent),
  });
  harnessRef.current = h;
  try {
    const started = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'apply-success' }),
    );
    h.succeedTask(started.taskId!, DOCUMENT);
    const ready = await h.service.get('local', started.id);
    expect(ready.status).toBe('ready');

    const applied = await h.service.apply('local', started.id);
    expect(applied).toMatchObject({
      status: 'applied',
      appliedSyncId: 7,
      document: DOCUMENT,
      diff: {
        summary: { created: 1, updated: 1, unchanged: 0, prerequisitesChanged: 1 },
      },
    });
    expect(applied.appliedAt).toBe(new Date(START).toISOString());
    expect(applied.rejectedAt).toBeUndefined();
    expect(h.commitCalls).toHaveLength(1);

    const afterApply = await h.service.get('local', started.id);
    expect(afterApply.status).toBe('applied');
    expect(afterApply.diff?.summary).toEqual({
      created: 1,
      updated: 1,
      unchanged: 0,
      prerequisitesChanged: 1,
    });
    const duplicate = await h.service.apply('local', started.id);
    expect(duplicate).toEqual(afterApply);
    expect(h.commitCalls).toHaveLength(1);

    commitBehaviour = async () => ({
      status: 'rejected',
      error: new SyncDomainError({
        code: 'rejected',
        message: 'Concept limit reached',
        domainCode: 'learning.concepts_limit',
      }),
    });
    const refusedStart = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'apply-refused' }),
    );
    h.succeedTask(refusedStart.taskId!, DOCUMENT);
    await h.service.get('local', refusedStart.id);
    const refusal = await expectGatewayError(h.service.apply('local', refusedStart.id), {
      code: 'conflict',
      message: 'Concept limit reached',
      domainCode: 'learning.concepts_limit',
    });
    expect(refusal.retryable).toBe(false);
    const stillReady = await h.service.get('local', refusedStart.id);
    expect(stillReady.status).toBe('ready');
    expect(stillReady.appliedSyncId).toBeUndefined();
    expect(stillReady.appliedAt).toBeUndefined();
    expect(stillReady.diff?.summary).toEqual({
      created: 0,
      updated: 0,
      unchanged: 2,
      prerequisitesChanged: 0,
    });
  } finally {
    h.db.close();
  }
});

test('reject, invalid transitions and list ordering are caller scoped', async () => {
  const h = await createHarness();
  try {
    const first = await h.service.submit('local', goalRequest({ idempotencyKey: 'list-1' }));
    h.advance();
    const second = await h.service.submit('local', goalRequest({ idempotencyKey: 'list-2' }));
    h.advance();
    const third = await h.service.submit('local', goalRequest({ idempotencyKey: 'list-3' }));
    const other = await h.service.submit('caller-2', goalRequest({ idempotencyKey: 'list-other' }));
    expect(new Set([first.id, second.id, third.id, other.id]).size).toBe(4);

    await expectGatewayError(h.service.reject('local', first.id), { code: 'conflict' });
    await expectGatewayError(h.service.apply('local', first.id), { code: 'conflict' });

    h.succeedTask(third.taskId!, DOCUMENT);
    const list = await h.service.list('local');
    expect(list.generations.map((record) => record.id)).toEqual([third.id, second.id, first.id]);
    expect(list.generations[0]?.status).toBe('ready');
    expect(list.generations[0]?.diff?.summary.created).toBe(2);
    expect(list.generations.some((record) => record.id === other.id)).toBe(false);

    const limited = await h.service.list('local', 2);
    expect(limited.generations.map((record) => record.id)).toEqual([third.id, second.id]);
    await expectGatewayError(h.service.list('local', 0), { code: 'invalid_request' });
    await expectGatewayError(h.service.list('local', 51), { code: 'invalid_request' });

    const rejected = await h.service.reject('local', third.id);
    expect(rejected).toMatchObject({ status: 'rejected' });
    expect(rejected.rejectedAt).toBe(new Date(h.clock.value).toISOString());
    expect(rejected.diff).toBeUndefined();
    expect(rejected.document).toEqual(DOCUMENT);
    await expectGatewayError(h.service.reject('local', third.id), { code: 'conflict' });
    await expectGatewayError(h.service.apply('local', third.id), { code: 'conflict' });
    await expectGatewayError(h.service.reject('caller-2', third.id), { code: 'not_found' });
    await expectGatewayError(h.service.reject('local', other.id), { code: 'not_found' });
    await expectGatewayError(h.service.reject('caller-2', other.id), { code: 'conflict' });
  } finally {
    h.db.close();
  }
});

test('initialize recovers active records, links task-store matches and fails interrupted submissions', async () => {
  const h = await createHarness();
  try {
    const attached = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'recover-attached' }),
    );
    h.succeedTask(attached.taskId!, DOCUMENT);

    const linkable = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'recover-linkable' }),
    );
    h.succeedTask(linkable.taskId!, DOCUMENT);
    h.db.write((sql) =>
      sql.run(
        "UPDATE program_generations SET task_id = NULL, attempts = 0, status = 'queued' WHERE id = ?",
        linkable.id,
      ),
    );

    const interrupted = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'recover-interrupted' }),
    );
    h.tasks.delete(interrupted.taskId!);
    h.db.write((sql) =>
      sql.run(
        "UPDATE program_generations SET task_id = NULL, attempts = 0, status = 'queued' WHERE id = ?",
        interrupted.id,
      ),
    );

    const missingTask = await h.service.submit(
      'caller-2',
      goalRequest({ idempotencyKey: 'recover-missing' }),
    );
    h.tasks.delete(missingTask.taskId!);

    const submitsBefore = h.submitCalls.length;
    await h.service.initialize();
    expect(h.submitCalls).toHaveLength(submitsBefore);

    const recoveredAttached = await h.service.get('local', attached.id);
    expect(recoveredAttached.status).toBe('ready');
    const recoveredLink = await h.service.get('local', linkable.id);
    expect(recoveredLink).toMatchObject({ status: 'ready', attempts: 1, taskId: linkable.taskId });
    const recoveredInterrupted = await h.service.get('local', interrupted.id);
    expect(recoveredInterrupted).toMatchObject({
      status: 'failed',
      error: {
        code: 'program_generation_interrupted',
        message: 'Generation was interrupted before a task was started',
        retryable: true,
      },
    });
    const recoveredMissing = await h.service.get('caller-2', missingTask.id);
    expect(recoveredMissing).toMatchObject({
      status: 'failed',
      error: { code: 'program_generation_task_missing' },
    });
  } finally {
    h.db.close();
  }
});

test('malformed stored rows throw a stable internal error instead of guessing', async () => {
  const h = await createHarness();
  try {
    const started = await h.service.submit('local', goalRequest({ idempotencyKey: 'corrupt-row' }));
    h.succeedTask(started.taskId!, DOCUMENT);
    await h.service.get('local', started.id);
    h.db.write((sql) =>
      sql.run(
        'UPDATE program_generations SET document_json = ? WHERE id = ?',
        '{not-json',
        started.id,
      ),
    );
    const error = await expectGatewayError(h.service.get('local', started.id), {
      code: 'internal',
      message: 'Stored program generation record is unreadable',
    });
    expect(error.name).toBe('GatewayError');
    expect(h.errors.some((entry) => entry.context.includes('project'))).toBe(true);
    expect(JSON.stringify(h.errors)).not.toContain('{not-json');

    const digestStarted = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'corrupt-digest' }),
    );
    h.succeedTask(digestStarted.taskId!, DOCUMENT);
    await h.service.get('local', digestStarted.id);
    h.db.write((sql) =>
      sql.run(
        'UPDATE program_generations SET digest = ? WHERE id = ?',
        '0'.repeat(64),
        digestStarted.id,
      ),
    );
    await expectGatewayError(h.service.get('local', digestStarted.id), {
      code: 'internal',
      message: 'Stored program generation record is unreadable',
    });
  } finally {
    h.db.close();
  }
});

test('record projection omits undefined optional fields', async () => {
  const h = await createHarness();
  try {
    const record: ProgramGenerationRecord = await h.service.submit(
      'local',
      goalRequest({ idempotencyKey: 'omit-fields' }),
    );
    expect(Object.hasOwn(record, 'instruction')).toBe(false);
    expect(Object.hasOwn(record, 'document')).toBe(false);
    expect(Object.hasOwn(record, 'digest')).toBe(false);
    expect(Object.hasOwn(record, 'diff')).toBe(false);
    expect(Object.hasOwn(record, 'diagnostics')).toBe(false);
    expect(Object.hasOwn(record, 'error')).toBe(false);
    expect(Object.hasOwn(record, 'finishedAt')).toBe(false);
    expect(Object.hasOwn(record, 'appliedAt')).toBe(false);
    expect(Object.hasOwn(record, 'rejectedAt')).toBe(false);
    expect(Object.hasOwn(record, 'appliedSyncId')).toBe(false);
  } finally {
    h.db.close();
  }
});
