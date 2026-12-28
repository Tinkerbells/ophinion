import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { ProgramDocument } from '@ophinion/program';
import type {
  ChatMessage,
  ChatSessionsSnapshot,
  ChatTranscriptSnapshot,
  JsonValue,
  TaskRecord,
  TaskStatus,
  TaskSubmitRequest,
  TaskSubmitResponse,
  TaskUsage,
  TutorProgram,
  TutorProgramAction,
  TutorProgramReview,
} from '@ophinion/protocol/llm';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { LearningCore } from '../learning/index.js';
import { SyncSequencer } from '../sync/index.js';
import type { TaskEvent } from './events.js';
import { GatewayError } from './errors.js';
import {
  ProgramGenerationService,
  type ProgramGenerationChatPort,
  type ProgramGenerationGatewayPort,
} from './program-generation.js';
import { programGenerationsModule } from './program-generation-schema.js';
import {
  TutorProgramService,
  type TutorProgramChatPort,
  type TutorProgramOffer,
  type TutorProgramStorePort,
} from './tutor-program.js';

const OWNER = 'local';
const START = Date.UTC(2026, 11, 27, 12, 0, 0);
const GOAL = 'Two-week JavaScript interview prep with async focus';
const HIDDEN_REFERENCE = 'SECRET_REFERENCE_DO_NOT_LEAK';
const HIDDEN_ASSISTANT = 'HIDDEN_ASSISTANT_TEACHING';
const HIDDEN_SESSION_GOAL = 'HIDDEN_SESSION_GOAL';
const AFTER_OFFER = 'MESSAGE_AFTER_OFFER';

const DOCUMENT: ProgramDocument = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    {
      id: 'scope',
      title: 'Lexical scope',
      topic: 'javascript',
      prerequisites: [],
    },
    {
      id: 'closures',
      title: 'Closures',
      topic: 'javascript',
      prerequisites: ['scope'],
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

async function settle(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

interface DeferredTaskOptions {
  readonly autoSucceedDocument?: ProgramDocument;
}

class FakeGateway implements ProgramGenerationGatewayPort {
  readonly tasks = new Map<string, TaskRecord>();
  readonly submitCalls: Array<{ callerId: string; request: TaskSubmitRequest }> = [];
  readonly listeners = new Map<string, Set<(event: TaskEvent) => void>>();
  readonly taskStore = { list: () => [...this.tasks.values()] };
  getTaskCalls = 0;
  nextOptions: DeferredTaskOptions | undefined;
  taskCounter = 1;
  clock: { value: number };

  constructor(clock: { value: number }) {
    this.clock = clock;
  }

  async submitTask(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse> {
    this.submitCalls.push({
      callerId,
      request: { ...request, messages: request.messages.map((message) => ({ ...message })) },
    });
    const id = `task-${this.taskCounter++}`;
    const nowIso = new Date(this.clock.value).toISOString();
    const options = this.nextOptions;
    this.nextOptions = undefined;
    const succeeded = options?.autoSucceedDocument !== undefined;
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
      status: succeeded ? 'succeeded' : 'queued',
      attempts: 1,
      createdAt: nowIso,
      ...(succeeded
        ? {
            finishedAt: nowIso,
            result: {
              text: JSON.stringify(options.autoSucceedDocument),
              structured: options.autoSucceedDocument as unknown as JsonValue,
              usage: usage(),
            },
          }
        : { result: null }),
      error: null,
      usage: null,
      toolCalls: { total: 0, events: [] },
      permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
      workspaceId: null,
      schemaVersion: 1,
    };
    this.tasks.set(id, record);
    // The gateway acknowledges the queued submission even when the task is already terminal;
    // this models the fast-terminal race the service must reconcile after subscribing.
    return { taskId: id, status: 'queued', deduplicated: false };
  }

  async getTask(callerId: string, taskId: string): Promise<TaskRecord> {
    this.getTaskCalls += 1;
    const record = this.tasks.get(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    return structuredClone(record);
  }

  async cancelTask(
    callerId: string,
    taskId: string,
  ): Promise<{ taskId: string; status: TaskStatus; cancelled: boolean }> {
    const record = this.tasks.get(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    this.tasks.set(taskId, {
      ...record,
      status: 'cancelled',
      finishedAt: new Date(this.clock.value).toISOString(),
    });
    this.emitStatus(taskId, 'cancelled');
    return { taskId, status: 'cancelled', cancelled: true };
  }

  subscribeTaskEvents(
    taskId: string,
    callerId: string,
    listener: (event: TaskEvent) => void,
  ): () => void {
    const record = this.tasks.get(taskId);
    if (!record || record.callerId !== callerId) {
      throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
    }
    if (
      record.status === 'succeeded' ||
      record.status === 'failed' ||
      record.status === 'cancelled'
    ) {
      return () => undefined;
    }
    const listeners = this.listeners.get(taskId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(taskId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(taskId);
    };
  }

  setRunning(taskId: string): void {
    const record = this.requireTask(taskId);
    this.tasks.set(taskId, { ...record, status: 'running' });
    this.emitStatus(taskId, 'running');
  }

  succeed(taskId: string, document: ProgramDocument): void {
    const record = this.requireTask(taskId);
    const nowIso = new Date(this.clock.value).toISOString();
    this.tasks.set(taskId, {
      ...record,
      status: 'succeeded',
      finishedAt: nowIso,
      result: {
        text: JSON.stringify(document),
        structured: document as unknown as JsonValue,
        usage: usage(),
      },
      error: null,
    });
    this.emitStatus(taskId, 'succeeded');
  }

  fail(taskId: string): void {
    const record = this.requireTask(taskId);
    const nowIso = new Date(this.clock.value).toISOString();
    this.tasks.set(taskId, {
      ...record,
      status: 'failed',
      finishedAt: nowIso,
      result: null,
      error: { code: 'llm_unavailable', message: 'Provider failed', retryable: true },
    });
    this.emitStatus(taskId, 'failed');
  }

  private requireTask(taskId: string): TaskRecord {
    const record = this.tasks.get(taskId);
    if (!record) throw new Error(`missing task ${taskId}`);
    return record;
  }

  private emitStatus(taskId: string, status: TaskStatus): void {
    const listeners = [...(this.listeners.get(taskId) ?? [])];
    const at = new Date(this.clock.value).toISOString();
    for (const listener of listeners) listener({ kind: 'status', taskId, status, at });
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
      for (const listener of listeners) listener({ kind: 'finished', taskId, status, at });
      this.listeners.delete(taskId);
    }
  }
}

class FakeStore implements TutorProgramStorePort {
  readonly offers = new Map<string, TutorProgramOffer>();

  putOffer(sessionId: string, messageId: string, offer: Partial<TutorProgramOffer> = {}): void {
    this.offers.set(`${sessionId}\u0000${messageId}`, {
      goal: GOAL,
      modelId: 'cfg-1/openai/gpt-4o',
      reasoningLevel: 'high',
      turnId: 'turn-1',
      ...offer,
    });
  }

  tutorOffer(sessionId: string, messageId: string): TutorProgramOffer | undefined {
    return this.offers.get(`${sessionId}\u0000${messageId}`);
  }
}

class FakeChat implements ProgramGenerationChatPort, TutorProgramChatPort {
  readonly sessions = new Map<string, ChatTranscriptSnapshot>();
  readonly published: TutorProgram[] = [];

  seedSession(sessionId: string, messageId: string): void {
    const createdAt = new Date(START).toISOString();
    const messages: ChatMessage[] = [
      {
        id: `${sessionId}-learner-1`,
        turnId: 'turn-1',
        seq: 1,
        role: 'learner',
        text: 'I want a two-week JavaScript interview plan focused on async APIs.',
        createdAt,
      },
      {
        id: messageId,
        turnId: 'turn-1',
        seq: 2,
        role: 'assistant',
        text: 'I can prepare a reviewable program offer.',
        createdAt,
        tutor: { kind: 'program', goal: GOAL },
      },
      {
        id: `${sessionId}-study`,
        turnId: 'turn-1',
        seq: 3,
        role: 'study',
        text: 'Step title',
        createdAt,
        step: {
          id: `${sessionId}-step`,
          sessionId,
          conceptId: 'scope',
          conceptVersion: 'v1:1',
          title: 'Step title',
          topic: 'javascript',
          prompt: 'Explain scope.',
          mode: 'recall',
          reason: 'new',
          phase: 'discussing',
          revision: 2,
          answer: 'hidden answer',
          revealed: true,
          reference: HIDDEN_REFERENCE,
        },
      },
      {
        id: `${sessionId}-assistant-2`,
        turnId: 'turn-2',
        seq: 4,
        role: 'assistant',
        text: HIDDEN_ASSISTANT,
        createdAt,
      },
      {
        id: `${sessionId}-learner-2`,
        turnId: 'turn-2',
        seq: 5,
        role: 'learner',
        text: AFTER_OFFER,
        createdAt,
      },
    ];
    this.sessions.set(sessionId, {
      session: {
        id: sessionId,
        title: 'Program planning',
        goal: HIDDEN_SESSION_GOAL,
        modelId: 'cfg-1/openai/gpt-4o',
        reasoningLevel: 'high',
        createdAt,
        updatedAt: createdAt,
        lastActivityAt: createdAt,
        busy: false,
      },
      messages,
      hasOlder: false,
    });
  }

  list(): ChatSessionsSnapshot {
    return {
      sessions: [...this.sessions.values()].map((snapshot) => snapshot.session),
      hasOlder: false,
    };
  }

  transcript(sessionId: string): ChatTranscriptSnapshot {
    const snapshot = this.sessions.get(sessionId);
    if (!snapshot) throw new Error(`missing session ${sessionId}`);
    return snapshot;
  }

  taskContent = {
    redactText: (text: string) => text.split('SECRET').join('[redacted]'),
  };

  publishProgram(program: TutorProgram): void {
    this.published.push(program);
  }
}

interface Harness {
  readonly db: DaemonDatabase;
  readonly core: LearningCore;
  readonly gateway: FakeGateway;
  readonly store: FakeStore;
  readonly chat: FakeChat;
  readonly generation: ProgramGenerationService;
  readonly service: TutorProgramService;
  readonly clock: { value: number };
  seedOffer(sessionId: string, messageId: string): void;
  advance(ms?: number): void;
  newService(): TutorProgramService;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createHarness(): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-tutor-program-'));
  const db = await openDaemonDatabase({
    path: ':memory:',
    modules: [programGenerationsModule],
  });
  const clock = { value: START };
  const core = new LearningCore({
    dataDir,
    sequencer: new SyncSequencer(),
    now: () => clock.value,
    snapshotEvery: 0,
    onError: () => {},
  });
  await core.init();
  cleanups.push(async () => {
    await core.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await core.commitGraphIntent({
    kind: 'upsertConcept',
    concept: { id: 'scope', title: 'Lexical scope', topic: 'javascript' },
  });
  const gateway = new FakeGateway(clock);
  const store = new FakeStore();
  const chat = new FakeChat();
  let generationCounter = 1;
  const generation = new ProgramGenerationService({
    database: db,
    gateway,
    chat,
    learning: core,
    now: () => clock.value,
    idFactory: () => `gen-${generationCounter++}`,
    reportError: () => {},
  });
  const service = new TutorProgramService({
    database: db,
    gateway,
    generation,
    store,
    chat,
    learning: core,
    now: () => clock.value,
    reportError: () => {},
  });
  const harness: Harness = {
    db,
    core,
    gateway,
    store,
    chat,
    generation,
    service,
    clock,
    seedOffer(sessionId, messageId) {
      store.putOffer(sessionId, messageId);
      chat.seedSession(sessionId, messageId);
    },
    advance(ms = 1000) {
      clock.value += ms;
    },
    newService() {
      return new TutorProgramService({
        database: db,
        gateway,
        generation,
        store,
        chat,
        learning: core,
        now: () => clock.value,
        reportError: () => {},
      });
    },
  };
  return harness;
}

function action(
  sessionId: string,
  messageId: string,
  body:
    | { kind: 'generate' }
    | { kind: 'review' | 'reject' | 'cancel'; generationId: string }
    | { kind: 'apply'; generationId: string; reviewToken: string }
    | { kind: 'revise'; generationId: string; instruction: string; operationId: string }
    | { kind: 'retry'; generationId: string; operationId: string },
): TutorProgramAction {
  return { sessionId, messageId, ...body } as TutorProgramAction;
}

async function expectConflict(task: Promise<unknown>, domainCode: string): Promise<void> {
  await expect(task).rejects.toMatchObject({ code: 'conflict', domainCode });
}

test('tutors generate, review, guard drift and apply exactly once', async () => {
  const h = await createHarness();
  h.seedOffer('session-1', 'offer-1');

  const started = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', { kind: 'generate' }),
  );
  expect(started.program).toMatchObject({
    sessionId: 'session-1',
    messageId: 'offer-1',
    generationId: 'gen-1',
    status: 'queued',
  });
  expect(started.record).toMatchObject({
    id: 'gen-1',
    source: { kind: 'chat', chatSessionId: 'session-1' },
    status: 'queued',
  });
  expect(started.reviewToken).toBeUndefined();
  expect(h.service.current('session-1')).toEqual(started.program);
  expect(h.chat.published.at(-1)).toEqual(started.program);
  expect(h.gateway.submitCalls).toHaveLength(1);
  const submit = h.gateway.submitCalls[0]!.request;
  expect(submit.route).toEqual({
    configId: 'cfg-1',
    model: 'openai/gpt-4o',
    reasoningLevel: 'high',
  });
  const sourceMessage = submit.messages[2]?.content ?? '';
  expect(sourceMessage).toContain(GOAL);
  expect(sourceMessage).toContain('two-week JavaScript interview plan');
  expect(sourceMessage).not.toContain(HIDDEN_REFERENCE);
  expect(sourceMessage).not.toContain(HIDDEN_ASSISTANT);
  expect(sourceMessage).not.toContain(HIDDEN_SESSION_GOAL);
  expect(sourceMessage).not.toContain(AFTER_OFFER);
  expect(JSON.stringify(h.gateway.submitCalls)).not.toContain(HIDDEN_REFERENCE);

  const duplicate = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', { kind: 'generate' }),
  );
  expect(duplicate.program.generationId).toBe('gen-1');
  expect(h.gateway.submitCalls).toHaveLength(1);

  const taskId = started.record.taskId!;
  h.gateway.setRunning(taskId);
  await settle();
  expect(h.service.current('session-1')?.status).toBe('running');
  expect(h.chat.published.at(-1)?.status).toBe('running');

  h.gateway.succeed(taskId, DOCUMENT);
  await settle();
  expect(h.service.current('session-1')?.status).toBe('ready');
  expect(h.chat.published.at(-1)?.status).toBe('ready');

  const reviewed = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', { kind: 'review', generationId: 'gen-1' }),
  );
  expect(reviewed.record).toMatchObject({ status: 'ready', diff: { created: ['closures'] } });
  expect(reviewed.reviewToken).toMatch(/^prv_/);
  const reviewedAgain = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', { kind: 'review', generationId: 'gen-1' }),
  );
  expect(reviewedAgain.reviewToken).toBe(reviewed.reviewToken);

  await expect(h.generation.apply(OWNER, 'gen-1')).rejects.toMatchObject({
    code: 'conflict',
    domainCode: 'program.review_required',
  });

  // Manual graph drift after review must refuse the old token inside the learning writer.
  await h.core.commitGraphIntent({
    kind: 'upsertConcept',
    concept: { id: 'scope', title: 'Scope edited manually', topic: 'javascript' },
  });
  await expectConflict(
    h.service.action(
      OWNER,
      action('session-1', 'offer-1', {
        kind: 'apply',
        generationId: 'gen-1',
        reviewToken: reviewed.reviewToken!,
      }),
    ),
    'learning.program_drift',
  );
  expect(h.service.current('session-1')?.status).toBe('ready');
  expect(h.core.conceptView('scope')?.title).toBe('Scope edited manually');
  expect(h.core.conceptView('closures')).toBeNull();

  const refreshed = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', { kind: 'review', generationId: 'gen-1' }),
  );
  expect(refreshed.reviewToken).not.toBe(reviewed.reviewToken);
  expect(refreshed.record.diff?.concepts.find((entry) => entry.id === 'scope')).toMatchObject({
    status: 'updated',
    fields: { title: { from: 'Scope edited manually', to: 'Lexical scope' } },
  });
  await expectConflict(
    h.service.action(
      OWNER,
      action('session-1', 'offer-1', {
        kind: 'apply',
        generationId: 'gen-1',
        reviewToken: reviewed.reviewToken!,
      }),
    ),
    'program.review_invalid',
  );

  const applied = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', {
      kind: 'apply',
      generationId: 'gen-1',
      reviewToken: refreshed.reviewToken!,
    }),
  );
  expect(applied.program.status).toBe('applied');
  expect(applied.record.status).toBe('applied');
  expect(applied.record.appliedSyncId).toEqual(expect.any(Number));
  expect(applied.reviewToken).toBeUndefined();
  expect(h.core.conceptView('scope')?.title).toBe('Lexical scope');
  expect(h.core.conceptView('closures')?.title).toBe('Closures');
  expect(h.chat.published.at(-1)).toEqual(applied.program);

  const seqBeforeDuplicate = h.core.journalSeq;
  const duplicateApply = await h.service.action(
    OWNER,
    action('session-1', 'offer-1', {
      kind: 'apply',
      generationId: 'gen-1',
      reviewToken: refreshed.reviewToken!,
    }),
  );
  expect(duplicateApply.record.appliedSyncId).toBe(applied.record.appliedSyncId);
  expect(h.core.journalSeq).toBe(seqBeforeDuplicate);
  expect(h.chat.published.filter((program) => program.status === 'applied')).toHaveLength(1);
});

test('revision operations are durable and idempotent; terminal generate stays stable', async () => {
  const h = await createHarness();
  h.seedOffer('session-2', 'offer-2');
  const initial = await h.service.action(
    OWNER,
    action('session-2', 'offer-2', { kind: 'generate' }),
  );
  h.gateway.succeed(initial.record.taskId!, DOCUMENT);
  await settle();
  expect(h.service.current('session-2')?.status).toBe('ready');

  const revised = await h.service.action(
    OWNER,
    action('session-2', 'offer-2', {
      kind: 'revise',
      generationId: 'gen-1',
      instruction: 'Emphasize closures and prototypes',
      operationId: 'rev-op-1',
    }),
  );
  expect(revised.program).toMatchObject({
    generationId: 'gen-2',
    status: 'queued',
  });
  expect(revised.record).toMatchObject({
    id: 'gen-2',
    status: 'queued',
    source: { kind: 'chat', chatSessionId: 'session-2' },
    instruction: 'Emphasize closures and prototypes',
  });
  expect(h.gateway.submitCalls).toHaveLength(2);
  const revisionSubmit = h.gateway.submitCalls[1]!.request;
  expect(revisionSubmit.route).toEqual(h.gateway.submitCalls[0]!.request.route);
  expect(revisionSubmit.messages[2]?.content).toContain(GOAL);
  expect(revisionSubmit.messages[2]?.content).not.toContain(HIDDEN_REFERENCE);
  expect(revisionSubmit.messages.some((entry) => entry.content.includes('prototypes'))).toBe(true);
  const row = h.db.read((sql) =>
    sql.get<{ parent_generation_id: string | null; offer_message_id: string | null }>(
      `SELECT parent_generation_id, offer_message_id FROM program_generations WHERE id = 'gen-2'`,
    ),
  );
  expect(row).toEqual({ parent_generation_id: 'gen-1', offer_message_id: 'offer-2' });

  const duplicateRevision = await h.service.action(
    OWNER,
    action('session-2', 'offer-2', {
      kind: 'revise',
      generationId: 'gen-1',
      instruction: 'Emphasize closures and prototypes',
      operationId: 'rev-op-1',
    }),
  );
  expect(duplicateRevision.program.generationId).toBe('gen-2');
  expect(h.gateway.submitCalls).toHaveLength(2);

  await expectConflict(
    h.service.action(
      OWNER,
      action('session-2', 'offer-2', {
        kind: 'revise',
        generationId: 'gen-1',
        instruction: 'Different instruction for the same operation',
        operationId: 'rev-op-1',
      }),
    ),
    'program.operation_conflict',
  );
  await expectConflict(
    h.service.action(
      OWNER,
      action('session-2', 'offer-2', {
        kind: 'revise',
        generationId: 'gen-2',
        instruction: 'Revise while active',
        operationId: 'rev-op-2',
      }),
    ),
    'program.invalid_state',
  );
  expect(h.gateway.submitCalls).toHaveLength(2);

  // Cancelled generation is returned by duplicate generate without a paid retry.
  h.seedOffer('session-3', 'offer-3');
  const third = await h.service.action(OWNER, action('session-3', 'offer-3', { kind: 'generate' }));
  const cancelled = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', { kind: 'cancel', generationId: third.record.id }),
  );
  expect(cancelled.program.status).toBe('cancelled');
  expect(cancelled.reviewToken).toBeUndefined();
  const duplicateCancel = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', { kind: 'cancel', generationId: third.record.id }),
  );
  expect(duplicateCancel.program.status).toBe('cancelled');
  const submitsBeforeDuplicateGenerate = h.gateway.submitCalls.length;
  const duplicateGenerate = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', { kind: 'generate' }),
  );
  expect(duplicateGenerate.program.generationId).toBe(third.record.id);
  expect(duplicateGenerate.program.status).toBe('cancelled');
  expect(h.gateway.submitCalls).toHaveLength(submitsBeforeDuplicateGenerate);

  // Failed generation also stays stable until an explicit revision.
  const cancelledRevision = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', {
      kind: 'revise',
      generationId: third.record.id,
      instruction: 'Regenerate after cancellation',
      operationId: 'rev-op-3',
    }),
  );
  h.gateway.fail(cancelledRevision.record.taskId!);
  await settle();
  expect(h.service.current('session-3')).toMatchObject({
    generationId: cancelledRevision.record.id,
    status: 'failed',
  });
  const failedSubmits = h.gateway.submitCalls.length;
  const failedGenerate = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', { kind: 'generate' }),
  );
  expect(failedGenerate.program).toMatchObject({
    generationId: cancelledRevision.record.id,
    status: 'failed',
  });
  expect(h.gateway.submitCalls).toHaveLength(failedSubmits);

  const retried = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', {
      kind: 'retry',
      generationId: cancelledRevision.record.id,
      operationId: 'retry-op-1',
    }),
  );
  expect(retried.program.generationId).not.toBe(cancelledRevision.record.id);
  expect(retried.program.status).toBe('queued');
  expect(retried.record).toMatchObject({
    status: 'queued',
    source: { kind: 'chat', chatSessionId: 'session-3' },
    instruction: 'Regenerate after cancellation',
  });
  expect(h.gateway.submitCalls).toHaveLength(failedSubmits + 1);
  const duplicateRetry = await h.service.action(
    OWNER,
    action('session-3', 'offer-3', {
      kind: 'retry',
      generationId: cancelledRevision.record.id,
      operationId: 'retry-op-1',
    }),
  );
  expect(duplicateRetry.program.generationId).toBe(retried.program.generationId);
  expect(h.gateway.submitCalls).toHaveLength(failedSubmits + 1);
  await expectConflict(
    h.service.action(
      OWNER,
      action('session-3', 'offer-3', {
        kind: 'retry',
        generationId: cancelledRevision.record.id,
        operationId: 'rev-op-3',
      }),
    ),
    'program.operation_conflict',
  );

  // Rejected generation also stays stable until an explicit revision.
  h.seedOffer('session-4', 'offer-4');
  const fourth = await h.service.action(
    OWNER,
    action('session-4', 'offer-4', { kind: 'generate' }),
  );
  h.gateway.succeed(fourth.record.taskId!, DOCUMENT);
  await settle();
  const rejected = await h.service.action(
    OWNER,
    action('session-4', 'offer-4', { kind: 'reject', generationId: fourth.record.id }),
  );
  expect(rejected.program.status).toBe('rejected');
  const rejectedDuplicate = await h.service.action(
    OWNER,
    action('session-4', 'offer-4', { kind: 'reject', generationId: fourth.record.id }),
  );
  expect(rejectedDuplicate.program.status).toBe('rejected');
  const rejectedGenerate = await h.service.action(
    OWNER,
    action('session-4', 'offer-4', { kind: 'generate' }),
  );
  expect(rejectedGenerate.program).toMatchObject({
    generationId: fourth.record.id,
    status: 'rejected',
  });
});

test('recovers active generations after restart and reconciles a fast-terminal task race', async () => {
  const h = await createHarness();
  h.seedOffer('session-5', 'offer-5');
  h.gateway.nextOptions = { autoSucceedDocument: DOCUMENT };
  const fast = await h.service.action(OWNER, action('session-5', 'offer-5', { kind: 'generate' }));
  expect(fast.program.status).toBe('queued');
  await settle(20);
  expect(h.service.current('session-5')).toMatchObject({
    generationId: fast.record.id,
    status: 'ready',
  });
  expect(h.chat.published.at(-1)?.status).toBe('ready');

  // Terminal program rows are not reloaded on startup.
  const beforeGetCalls = h.gateway.getTaskCalls;
  const firstService = h.newService();
  await firstService.initialize();
  expect(h.gateway.getTaskCalls).toBe(beforeGetCalls);
  expect(firstService.current('session-5')?.status).toBe('ready');
  firstService.close();

  h.seedOffer('session-6', 'offer-6');
  const active = await h.service.action(
    OWNER,
    action('session-6', 'offer-6', { kind: 'generate' }),
  );
  expect(active.program.status).toBe('queued');
  h.service.close();

  const restarted = h.newService();
  const publishedBefore = h.chat.published.length;
  await restarted.initialize();
  expect(restarted.current('session-6')).toMatchObject({
    generationId: active.record.id,
    status: 'queued',
  });
  expect(h.chat.published).toHaveLength(publishedBefore);

  h.gateway.succeed(active.record.taskId!, DOCUMENT);
  await settle(20);
  expect(restarted.current('session-6')?.status).toBe('ready');
  expect(h.chat.published.at(-1)?.status).toBe('ready');
  const review: TutorProgramReview = await restarted.action(
    OWNER,
    action('session-6', 'offer-6', { kind: 'review', generationId: active.record.id }),
  );
  expect(review.reviewToken).toBeDefined();
  expect(review.record.document).toEqual(DOCUMENT);
  restarted.close();
});
