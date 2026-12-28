import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  TUTOR_RESPONSE_TEXT,
  type ChatMessage,
  type ChatTurn,
  type StudyAction,
  type StudyOutcome,
  type StudyStep,
  type TaskRecord,
  type TutorEffect,
  type TutorIntent,
} from '@ophinion/protocol/llm';
import type {
  AttemptInput,
  LearningConceptView,
  LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  type LearningWidgetContribution,
} from '@ophinion/plugin-host';
import { openDaemonDatabase } from '../database/index.js';
import { SyncDomainError, type SyncTransactionCommitResult } from '../sync/index.js';
import { chatSessionsModule, ChatSessionStore } from './chat-store.js';
import { GatewayError } from './errors.js';
import { TUTOR_DISCOVERY_TOOL_NAMES } from './grants.js';
import { StudyService, type StudyChatPort, type StudyLearningPort } from './study-service.js';
import { TutorService, TUTOR_TOOL_NAMES, type TutorStorePort } from './tutor-service.js';
import type { ToolExecutionOutput } from './tools.js';

const MODEL_ID = 'local%2Fprovider/model';
const SECRET = 'runtime-secret-token';
const PRIVATE_ANSWER = 'Only the learner wrote this private answer';
const redactText = (text: string): string => text.split(SECRET).join('[redacted]');

interface FakeConcept {
  id: string;
  title: string;
  topic: string;
  description?: string;
  version: string;
  eligible: boolean;
  reason: LearningPlanItem['reason'];
  mastery: LearningConceptView['mastery'];
  needsReexplanation: boolean;
  lastOutcome: StudyOutcome | null;
  lastAttemptAt: string | null;
  attemptCount: number;
  unmetPrerequisites: string[];
}

function conceptView(concept: FakeConcept): LearningConceptView {
  return {
    id: concept.id,
    title: concept.title,
    ...(concept.description === undefined ? {} : { description: concept.description }),
    topic: concept.topic,
    prerequisites: [],
    mastery: concept.mastery,
    masterySource: null,
    stage: 0,
    intervalDays: 0,
    dueAt: null,
    needsReexplanation: concept.needsReexplanation,
    attemptCount: concept.attemptCount,
    lastAttemptAt: concept.lastAttemptAt,
    lastOutcome: concept.lastOutcome,
    unlocked: concept.eligible,
    unmetPrerequisites: concept.unmetPrerequisites,
  };
}

class FakeLearning implements StudyLearningPort {
  readonly concepts = new Map<string, FakeConcept>();

  add(input: {
    id: string;
    title?: string;
    topic?: string;
    description?: string;
    eligible?: boolean;
    reason?: LearningPlanItem['reason'];
    mastery?: LearningConceptView['mastery'];
    needsReexplanation?: boolean;
    lastOutcome?: StudyOutcome | null;
    lastAttemptAt?: string | null;
    attemptCount?: number;
    unmetPrerequisites?: string[];
  }): FakeConcept {
    const concept: FakeConcept = {
      id: input.id,
      title: input.title ?? input.id,
      topic: input.topic ?? 'topic',
      ...(input.description === undefined ? {} : { description: input.description }),
      version: `v1:${input.id}`,
      eligible: input.eligible ?? true,
      reason: input.reason ?? 'new',
      mastery: input.mastery ?? 'unseen',
      needsReexplanation: input.needsReexplanation ?? false,
      lastOutcome: input.lastOutcome ?? null,
      lastAttemptAt: input.lastAttemptAt ?? null,
      attemptCount: input.attemptCount ?? 0,
      unmetPrerequisites: input.unmetPrerequisites ?? [],
    };
    this.concepts.set(concept.id, concept);
    return concept;
  }

  private planItems(
    options: { reviewOnly?: boolean; excludeTopics?: string[] } = {},
  ): LearningPlanItem[] {
    const items: LearningPlanItem[] = [];
    for (const concept of this.concepts.values()) {
      if (!concept.eligible) continue;
      if (options.reviewOnly === true && concept.reason !== 'review') continue;
      if (options.excludeTopics?.includes(concept.topic) === true) continue;
      items.push({
        position: items.length + 1,
        conceptId: concept.id,
        title: concept.title,
        topic: concept.topic,
        reason: concept.reason,
        mastery: concept.mastery,
        dueAt: null,
        unmetPrerequisites: concept.unmetPrerequisites,
      });
    }
    return items;
  }

  conceptViews(): readonly LearningConceptView[] {
    return [...this.concepts.values()].map(conceptView);
  }

  conceptView(conceptId: string): LearningConceptView | null {
    const concept = this.concepts.get(conceptId);
    return concept === undefined ? null : conceptView(concept);
  }

  studyConceptVersion(conceptId: string): string | undefined {
    return this.concepts.get(conceptId)?.version;
  }

  studyEligible(conceptId: string): boolean {
    const concept = this.concepts.get(conceptId);
    return concept !== undefined && concept.eligible;
  }

  studyPlan(options: { reviewOnly: boolean; excludeTopics: string[] }): LearningPlanItem[] {
    return this.planItems(options);
  }

  plan(): {
    items: LearningPlanItem[];
    meta: { generatedAt: string; limit: number; totalEligible: number; remaining: number };
  } {
    const items = this.planItems();
    return {
      items: items.slice(0, 20),
      meta: {
        generatedAt: '2026-01-01T00:00:00.000Z',
        limit: 20,
        totalEligible: items.length,
        remaining: Math.max(0, items.length - 20),
      },
    };
  }

  async confirmStudyStep(input: {
    revision: number;
    conceptVersion: string;
    attempt: AttemptInput;
  }): Promise<SyncTransactionCommitResult> {
    const concept = this.concepts.get(input.attempt.conceptId);
    if (concept === undefined) {
      return {
        status: 'rejected',
        error: new SyncDomainError({
          code: 'not_found',
          message: 'Concept missing',
          domainCode: 'learning.concept_missing',
        }),
      };
    }
    return { status: 'accepted', syncId: 500 };
  }

  studyReceipt() {
    return undefined;
  }
}

const chatPort: StudyChatPort = {
  withStudyLock: async (_sessionId, task) => await task(),
  publishStudy: () => undefined,
  isStudyLocked: () => false,
};

const dataDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dataDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Harness {
  store: ChatSessionStore;
  tutorStore: TutorStorePort;
  learning: FakeLearning;
  study: StudyService;
  tutor: TutorService;
  authorized: { value: boolean };
  cleanup: () => void;
}

async function makeHarness(
  overrides: Partial<TutorStorePort> = {},
  options: { widgets?: () => readonly LearningWidgetContribution[] } = {},
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-tutor-'));
  dataDirs.push(dataDir);
  const db = await openDaemonDatabase({ path: ':memory:', modules: [chatSessionsModule] });
  const store = new ChatSessionStore(db);
  const learning = new FakeLearning();
  let stepCounter = 0;
  const study = new StudyService({
    store,
    learning,
    chat: chatPort,
    idFactory: () => `step-${++stepCounter}`,
    redactText,
  });
  const authorized = { value: true };
  const tutorStore: TutorStorePort = {
    get: (id) => store.get(id),
    activeStudyStep: (sessionId) => store.activeStudyStep(sessionId),
    getStudyStep: (stepId) => store.getStudyStep(stepId),
    tutorHistory: (sessionId, stepId) => store.tutorHistory(sessionId, stepId),
    recentLearnerMessages: (sessionId, limit) => store.recentLearnerMessages(sessionId, limit),
    tutorConceptFeedback: (sessionId, conceptId, limit) =>
      store.tutorConceptFeedback(sessionId, conceptId, limit),
    ...overrides,
  };
  const tutor = new TutorService({
    store: tutorStore,
    study,
    learning,
    redactText,
    authorized: () => authorized.value,
    ...(options.widgets === undefined ? {} : { widgets: options.widgets }),
  });
  return { store, tutorStore, learning, study, tutor, authorized, cleanup: () => db.close() };
}

let taskCounter = 0;

function makeRecord(options: {
  sessionId?: string;
  turnId?: string;
  assistantMessageId?: string;
  intent?: TutorIntent;
  stepId?: string;
  revision?: number;
  operationId?: string;
  modelId?: string;
  prompt?: string;
  create?: boolean;
  status?: TaskRecord['status'];
  callerId?: string;
  taskId?: string;
  widgets?: string[];
  coreTools?: boolean | string[];
}): TaskRecord {
  const turnId = options.turnId ?? `turn-${++taskCounter}`;
  const sessionId = options.sessionId ?? 'session-1';
  const tutor =
    options.intent === undefined
      ? undefined
      : {
          intent: options.intent,
          ...(options.stepId === undefined ? {} : { stepId: options.stepId }),
          ...(options.revision === undefined ? {} : { revision: options.revision }),
          ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
          ...(options.widgets === undefined ? {} : { widgets: options.widgets }),
        };
  const chat: ChatTurn = {
    sessionId,
    turnId,
    learnerMessageId: `learner-${turnId}`,
    assistantMessageId: options.assistantMessageId ?? `assistant-${turnId}`,
    modelId: options.modelId ?? MODEL_ID,
    create: options.create ?? false,
    ...(tutor === undefined ? {} : { tutor }),
  };
  return {
    id: options.taskId ?? `task-${turnId}-${++taskCounter}`,
    callerId: options.callerId ?? 'local-runtime',
    idempotencyKey: `key-${turnId}`,
    payloadHash: 'hash',
    purpose: 'chat',
    request: {
      purpose: 'chat',
      messages: [{ role: 'user', content: options.prompt ?? 'Current learner prompt' }],
      chat,
    },
    routeSnapshot: {
      configId: 'local%2Fprovider',
      providerType: 'http',
      model: 'model',
      toolPolicy: {
        ...(options.coreTools === undefined ? {} : { coreTools: options.coreTools }),
        preapproved: [],
        unmatched: 'deny',
      },
      fallbacks: [],
    },
    budget: { maxWallMs: 60_000 },
    deadlineAt: '2026-12-27T00:00:00.000Z',
    status: options.status ?? 'succeeded',
    attempts: 1,
    createdAt: '2026-12-26T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    usage: null,
    toolCalls: { total: 0, events: [] },
    permissionSummary: { requested: 0, allowed: 0, denied: 0, timedOut: 0 },
    workspaceId: null,
    schemaVersion: 4,
  };
}

function executionContext(record: TaskRecord, aborted = false, callId?: string) {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return {
    taskId: record.id,
    ...(callId === undefined ? {} : { callId }),
    callerId: record.callerId,
    workspaceId: null,
    signal: controller.signal,
    progress: () => undefined,
  };
}

function jsonObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function toolErrorInfo(json: Record<string, unknown>): { code?: string; message?: string } {
  const error = jsonObject(json.error);
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.message === 'string' ? { message: error.message } : {}),
  };
}

function tool(
  harness: Harness,
  record: TaskRecord,
  name: string,
  input: unknown,
  options: { aborted?: boolean; callId?: string } = {},
): { output: ToolExecutionOutput; json: Record<string, unknown> } {
  const registration = harness.tutor.tools(record).find((entry) => entry.name === name);
  if (registration === undefined) throw new Error(`Missing tool ${name}`);
  const output = registration.execute(
    input as never,
    executionContext(record, options.aborted === true, options.callId),
  ) as ToolExecutionOutput | Promise<ToolExecutionOutput>;
  if (output instanceof Promise) throw new Error('Unexpected async tool');
  return { output, json: JSON.parse(output.content) as Record<string, unknown> };
}

function commitTurn(
  harness: Harness,
  record: TaskRecord,
  options: {
    learnerText?: string;
    assistantText?: string;
    tutor?: { effect: TutorEffect; step?: StudyStep } | undefined;
  } = {},
) {
  const chat = record.request.chat!;
  return harness.store.commit({
    chat,
    learnerText: options.learnerText ?? record.request.messages[0]!.content,
    assistantText: options.assistantText ?? 'Tutor response',
    stopped: false,
    ...(options.tutor === undefined ? {} : { tutor: options.tutor }),
  });
}

async function startManualStep(
  harness: Harness,
  options: { sessionId?: string; conceptId?: string } = {},
): Promise<StudyStep> {
  const sessionId = options.sessionId ?? 'session-1';
  const action: StudyAction = {
    kind: 'start',
    sessionId,
    operationId: `op-${++taskCounter}`,
    action: 'learn',
    ...(options.conceptId === undefined ? {} : { conceptId: options.conceptId }),
  };
  const result = await harness.study.studyAction(action);
  if (result.step === undefined) throw new Error('Expected study step');
  return result.step;
}

async function beginAndAnswer(
  harness: Harness,
  step: StudyStep,
  options: {
    sessionId?: string;
    answer?: string;
    reviewModelId?: string;
    operationId?: string;
  } = {},
): Promise<{ step: StudyStep; operationId: string }> {
  const sessionId = options.sessionId ?? 'session-1';
  const begun = (
    await harness.study.studyAction({
      kind: 'begin',
      sessionId,
      operationId: `op-${++taskCounter}`,
      stepId: step.id,
      revision: step.revision,
    })
  ).step!;
  const operationId = options.operationId ?? `answer-${++taskCounter}`;
  const answered = (
    await harness.study.studyAction({
      kind: 'answer',
      sessionId,
      operationId,
      stepId: begun.id,
      revision: begun.revision,
      answer: options.answer ?? 'My submitted answer',
      ...(options.reviewModelId === undefined ? {} : { reviewModelId: options.reviewModelId }),
    })
  ).step!;
  return { step: answered, operationId };
}

async function createTutorQuestion(
  harness: Harness,
  options: {
    sessionId?: string;
    conceptId?: string;
    mode?: 'explain' | 'question';
    diagnostic?: boolean;
    text?: string;
    example?: string;
    question?: string;
    assistantMessageId?: string;
    callId?: string;
  } = {},
): Promise<{ step: StudyStep; record: TaskRecord; json: Record<string, unknown> }> {
  const sessionId = options.sessionId ?? 'session-1';
  const mode = options.mode ?? 'explain';
  const assistantMessageId = options.assistantMessageId ?? `assistant-question-${++taskCounter}`;
  const callId = options.callId ?? `call-question-${taskCounter}`;
  const record = makeRecord({
    sessionId,
    intent: 'conversation',
    create: true,
    assistantMessageId,
    prompt: 'Teach me and ask a question.',
  });
  const question = options.question ?? 'Why is this true?';
  const input =
    mode === 'explain'
      ? {
          mode,
          text: options.text ?? 'Here is the explanation.',
          example: options.example ?? 'Here is a concrete example.',
          question,
          ...(options.conceptId === undefined ? {} : { conceptId: options.conceptId }),
        }
      : {
          mode,
          text: options.text ?? question,
          ...(options.conceptId === undefined ? {} : { conceptId: options.conceptId }),
          ...(options.diagnostic === true ? { diagnostic: true } : {}),
        };
  const result = tool(harness, record, 'learning.present', input, { callId });
  expect(result.output.isError).toBeUndefined();
  const committed = harness.tutor.commit(record);
  expect(committed?.step).toBeDefined();
  commitTurn(harness, record, {
    learnerText: 'Teach me and ask a question.',
    assistantText: 'Here is the question.',
    tutor: committed,
  });
  harness.tutor.discard(record.id);
  const step = harness.store.activeStudyStep(sessionId);
  if (step === undefined) throw new Error('Expected active tutor question');
  return { step, record, json: result.json };
}

function makeResponseRecord(options: {
  sessionId?: string;
  step: StudyStep;
  operationId: string;
  modelId?: string;
  prompt?: string;
  assistantMessageId?: string;
  status?: TaskRecord['status'];
}): TaskRecord {
  return makeRecord({
    sessionId: options.sessionId ?? 'session-1',
    intent: 'response',
    stepId: options.step.id,
    revision: options.step.revision,
    operationId: options.operationId,
    modelId: options.modelId ?? MODEL_ID,
    prompt: options.prompt ?? TUTOR_RESPONSE_TEXT,
    ...(options.assistantMessageId === undefined
      ? {}
      : { assistantMessageId: options.assistantMessageId }),
    ...(options.status === undefined ? {} : { status: options.status }),
  });
}

async function answerTutorQuestion(
  harness: Harness,
  options: { sessionId?: string; answer?: string; reviewModelId?: string } = {},
): Promise<{ step: StudyStep; operationId: string }> {
  harness.learning.add({
    id: 'concept-a',
    title: 'Closures',
    topic: 'js',
    description: `Reference ${SECRET}`,
  });
  const created = await createTutorQuestion(harness, {
    sessionId: options.sessionId ?? 'session-1',
    conceptId: 'concept-a',
    mode: 'explain',
    text: 'A closure keeps its lexical environment.',
    example: 'const f = () => x;',
    question: 'Why does the captured variable survive?',
  });
  return await answerTutorStep(harness, created.step, options);
}

async function answerTutorStep(
  harness: Harness,
  step: StudyStep,
  options: { sessionId?: string; answer?: string; reviewModelId?: string } = {},
): Promise<{ step: StudyStep; operationId: string }> {
  const sessionId = options.sessionId ?? 'session-1';
  if (step.mode === 'recall' && step.phase === 'explaining') {
    const begun = (
      await harness.study.studyAction({
        kind: 'begin',
        sessionId,
        operationId: `op-${++taskCounter}`,
        stepId: step.id,
        revision: step.revision,
      })
    ).step!;
    return await answerTutorStep(harness, begun, options);
  }
  const operationId = `answer-${++taskCounter}`;
  const answered = (
    await harness.study.studyAction({
      kind: 'answer',
      sessionId,
      operationId,
      stepId: step.id,
      revision: step.revision,
      answer: options.answer ?? PRIVATE_ANSWER,
      ...(options.reviewModelId === undefined ? {} : { reviewModelId: options.reviewModelId }),
    })
  ).step!;
  return { step: answered, operationId };
}

test('tool catalog is exactly six scoped learning tools and requires authorization', async () => {
  const harness = await makeHarness();
  try {
    expect(TUTOR_TOOL_NAMES).toEqual([
      'learning.get_plan',
      'learning.get_progress',
      'learning.get_concept',
      'learning.get_active_step',
      'learning.present',
      'learning.propose_assessment',
    ]);
    expect(harness.tutor.tools(makeRecord({}))).toEqual([]);
    const record = makeRecord({ intent: 'conversation' });
    const tools = harness.tutor.tools(record);
    expect(tools.map((entry) => entry.name)).toEqual([...TUTOR_TOOL_NAMES]);
    for (const entry of tools) {
      expect(entry.owner).toEqual({ kind: 'core' });
      expect(entry.group).toBe('core');
      expect(entry.scope).toBe('learning.tutor');
      expect(entry.category).toBe('other');
      expect(entry.requiredGrant).toBe('core');
      expect(entry.allowedCallers).toEqual([record.callerId]);
      expect(entry.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(entry.description).not.toContain(SECRET);
    }
    const planTool = tools.find((entry) => entry.name === 'learning.get_plan')!;
    harness.authorized.value = false;
    expect(harness.tutor.tools(record)).toEqual([]);
    expect(() => harness.tutor.prepare(record)).toThrow(GatewayError);
    const denied = planTool.execute({}, executionContext(record)) as ToolExecutionOutput;
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content)).toMatchObject({
      ok: false,
      error: { code: 'permission_denied' },
    });
  } finally {
    harness.cleanup();
  }
});

test('tool execution rejects mismatched context and aborted requests without staging', async () => {
  const harness = await makeHarness();
  try {
    const record = makeRecord({ intent: 'conversation' });
    const registration = harness.tutor
      .tools(record)
      .find((entry) => entry.name === 'learning.get_plan')!;
    const wrong = registration.execute(
      {},
      { ...executionContext(record), taskId: 'other-task' },
    ) as ToolExecutionOutput;
    expect(JSON.parse(wrong.content)).toMatchObject({
      ok: false,
      error: { code: 'unauthorized' },
    });
    const aborted = tool(harness, record, 'learning.get_plan', {}, { aborted: true });
    expect(aborted.output.errorCode).toBe('tool_timeout');
    harness.authorized.value = false;
    const revoked = registration.execute({}, executionContext(record)) as ToolExecutionOutput;
    expect(revoked.errorCode).toBe('permission_denied');
  } finally {
    harness.cleanup();
  }
});

test('bounded reads redact hidden material, hide submitted answers in conversation and reveal only disclosed references', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({
      id: 'concept-a',
      title: `Title ${SECRET}`,
      topic: 'topic',
      description: `Reference ${SECRET}`,
    });
    harness.learning.add({ id: 'concept-b', title: 'Second', topic: 'topic' });
    const step = await startManualStep(harness);
    const answered = await beginAndAnswer(harness, step, { answer: PRIVATE_ANSWER });
    const record = makeRecord({
      intent: 'conversation',
      stepId: answered.step.id,
      revision: answered.step.revision,
    });

    const plan = tool(harness, record, 'learning.get_plan', { limit: 1 });
    expect(plan.json).toMatchObject({ ok: true, returned: 1, totalEligible: 2, truncated: true });
    expect(JSON.stringify(plan.json)).not.toContain(SECRET);
    expect(JSON.stringify(plan.json)).not.toContain('Reference');
    const missing = tool(harness, record, 'learning.get_concept', { conceptId: 'missing' });
    expect(missing.output.isError).toBe(true);
    expect(missing.json).toMatchObject({ ok: false, error: { code: 'not_found' } });

    const active = tool(harness, record, 'learning.get_active_step', {});
    expect(active.json).toMatchObject({
      ok: true,
      activeStep: { id: answered.step.id, revealed: false },
    });
    expect(active.json.activeStep).not.toHaveProperty('answer');
    expect(JSON.stringify(active.json)).not.toContain(PRIVATE_ANSWER);
    expect(JSON.stringify(active.json)).not.toContain(SECRET);

    const conceptBefore = tool(harness, record, 'learning.get_concept', { conceptId: 'concept-a' });
    expect(conceptBefore.json).toMatchObject({ ok: true, released: false });
    expect(conceptBefore.json).not.toHaveProperty('description');

    const revealed = (
      await harness.study.studyAction({
        kind: 'reveal',
        sessionId: 'session-1',
        operationId: `op-${++taskCounter}`,
        stepId: answered.step.id,
        revision: answered.step.revision,
      })
    ).step!;
    const revealRecord = makeRecord({
      intent: 'conversation',
      stepId: revealed.id,
      revision: revealed.revision,
    });
    const activeAfter = tool(harness, revealRecord, 'learning.get_active_step', {});
    expect(activeAfter.json).toMatchObject({
      ok: true,
      activeStep: { revealed: true, reference: 'Reference [redacted]', assisted: true },
    });
    const conceptAfter = tool(harness, revealRecord, 'learning.get_concept', {
      conceptId: 'concept-a',
    });
    expect(conceptAfter.json).toMatchObject({
      ok: true,
      released: true,
      description: 'Reference [redacted]',
    });
    expect(JSON.stringify(conceptAfter.json)).not.toContain(SECRET);

    expect(tool(harness, record, 'learning.get_plan', { unknown: 1 }).output.isError).toBe(true);
    expect(tool(harness, record, 'learning.get_plan', { limit: 0 }).output.isError).toBe(true);
    expect(tool(harness, record, 'learning.get_progress', { limit: 21 }).output.isError).toBe(true);
    expect(tool(harness, record, 'learning.get_active_step', { extra: true }).output.isError).toBe(
      true,
    );
    expect(tool(harness, record, 'learning.get_concept', { conceptId: '' }).output.isError).toBe(
      true,
    );

    const system = harness.tutor.prepare(record)[0]!.content;
    expect(system).not.toContain(PRIVATE_ANSWER);
    expect(system).not.toContain(SECRET);
    expect(system).not.toContain('Reference');
  } finally {
    harness.cleanup();
  }
});

test('progress reports counts and confirmed gaps without percentages or references', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({
      id: 'weak',
      title: 'Weak concept',
      topic: 'a',
      mastery: 'learning',
      lastOutcome: 'incorrect',
      lastAttemptAt: '2026-01-01T00:00:00.000Z',
      attemptCount: 2,
      needsReexplanation: true,
      unmetPrerequisites: ['prereq-1'],
    });
    harness.learning.add({
      id: 'mastered',
      title: 'Mastered concept',
      topic: 'b',
      mastery: 'mastered',
      eligible: false,
      attemptCount: 3,
    });
    const record = makeRecord({ intent: 'conversation', sessionId: 'progress-session' });
    const progress = tool(harness, record, 'learning.get_progress', { limit: 1 });
    expect(progress.json).toMatchObject({
      ok: true,
      truncated: false,
      counts: {
        concepts: 2,
        mastered: 1,
        learning: 1,
        unseen: 0,
        attempted: 2,
        needsReexplanation: 1,
        locked: 1,
        withUnmetPrerequisites: 1,
      },
      confirmedWeakConcepts: [{ conceptId: 'weak', lastOutcome: 'incorrect' }],
      confirmedGaps: [{ conceptId: 'weak', unmetPrerequisites: ['prereq-1'] }],
    });
    expect(JSON.stringify(progress.json)).not.toContain('%');
    expect(JSON.stringify(progress.json)).not.toContain('description');
  } finally {
    harness.cleanup();
  }
});

test('conversation context carries policy, bounded plan choices, recent learner goals and relearn gaps without hidden content', async () => {
  const harness = await makeHarness({
    tutorConceptFeedback: () => [
      {
        stepId: 'prior-step',
        stepRevision: 5,
        outcome: 'incorrect',
        rationale: `Missed the queue order ${SECRET}`,
        misconception: 'Confused FIFO and LIFO',
        assisted: true,
      },
    ],
  });
  try {
    harness.learning.add({
      id: 'concept-a',
      title: 'Queues',
      topic: 'cs',
      reason: 'relearn',
      mastery: 'learning',
      needsReexplanation: true,
      lastOutcome: 'incorrect',
      lastAttemptAt: '2026-01-01T00:00:00.000Z',
      attemptCount: 2,
      unmetPrerequisites: ['prereq-1'],
      description: `Canonical reference ${SECRET}`,
    });
    harness.learning.add({ id: 'concept-b', title: 'Stacks', topic: 'cs' });
    harness.learning.add({ id: 'concept-c', title: 'Lists', topic: 'cs' });
    harness.learning.add({ id: 'concept-d', title: 'Trees', topic: 'cs' });

    const sessionId = 'conversation-policy';
    await commitTurn(harness, makeRecord({ sessionId, prompt: 'Old learner goal', create: true }), {
      learnerText: 'Old learner goal',
      assistantText: 'OLD ASSISTANT TEXT',
    });
    const planned = harness.tutor.prepare(
      makeRecord({
        sessionId,
        intent: 'conversation',
        prompt: `Plan study with ${SECRET}`,
      }),
    );
    const plannedSystem = planned[0]!.content;
    expect(plannedSystem).toContain('Phase-safe tutoring context (JSON)');
    expect(plannedSystem).toContain('Clarify ambiguous goals');
    expect(plannedSystem).toContain('at most two eligible alternatives');
    expect(plannedSystem).toContain('Generation needs separate approval');
    expect(plannedSystem).toContain('diagnostic:true');
    expect(plannedSystem).toContain('recentLearnerMessages');
    expect(plannedSystem).toContain('Old learner goal');
    expect(plannedSystem).not.toContain('OLD ASSISTANT TEXT');
    expect(plannedSystem).not.toContain(SECRET);
    expect(plannedSystem).not.toContain('Canonical reference');
    expect(plannedSystem).toContain('"conceptId":"concept-a"');
    expect(plannedSystem).toContain('"conceptId":"concept-b"');
    expect(plannedSystem).toContain('"conceptId":"concept-c"');
    expect(plannedSystem).not.toContain('concept-d');

    const relearnStep = await startManualStep(harness, {
      sessionId: 'relearn-session',
      conceptId: 'concept-a',
    });
    const relearn = harness.tutor.prepare(
      makeRecord({
        sessionId: 'relearn-session',
        intent: 'conversation',
        stepId: relearnStep.id,
        revision: relearnStep.revision,
      }),
    )[0]!.content;
    expect(relearn).toContain('relearnFeedback');
    expect(relearn).toContain('Missed the queue order [redacted]');
    expect(relearn).toContain('Confused FIFO and LIFO');
    expect(relearn).toContain('This is a relearning step, not a fresh blind review.');
    expect(relearn).not.toContain(SECRET);
    expect(relearn).toContain('"requiresBegin":true');
    expect(relearn).toContain('choose Begin');
  } finally {
    harness.cleanup();
  }
});

test('prepared context reports stale bindings without leaking stale step fields or raw transcript', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'concept-a', title: 'Secret Concept', topic: 'topic' });
    const step = await startManualStep(harness);
    const stale = makeRecord({
      intent: 'conversation',
      stepId: step.id,
      revision: step.revision + 9,
    });
    const system = harness.tutor.prepare(stale)[0]!.content;
    expect(system).toContain('"stepStale":true');
    expect(system).toContain('"activeStep":null');
    expect(system).not.toContain('Secret Concept');
    expect(system).not.toContain('Canonical reference');

    const ordinary = makeRecord({ prompt: `Plain ${SECRET}` });
    expect(harness.tutor.prepare(ordinary)).toEqual([
      { role: 'user', content: 'Plain [redacted]' },
    ]);
  } finally {
    harness.cleanup();
  }
});

test('natural conversation creates an answerable new-material question with tutorRequest and distinct explanation, example and question', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'concept-a', title: 'Recursion', topic: 'cs', reason: 'new' });
    harness.learning.add({ id: 'concept-b', title: 'Stacks', topic: 'cs', reason: 'new' });
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      assistantMessageId: 'assistant-q-1',
      prompt: 'Teach me recursion',
    });
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'explain',
        text: 'Recursion calls itself.',
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'explain',
        text: 'Same text',
        example: 'same text',
        question: 'Different question?',
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'question',
        text: 'Which concept starts?',
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'explain',
        text: 'Recursion calls itself with a smaller input.',
        example: 'factorial(3) calls factorial(2).',
        question: 'Why must the base case exist?',
        conceptId: 'missing',
      }).json,
    ).toMatchObject({ ok: false });

    const input = {
      mode: 'explain',
      text: `Recursion calls itself with a smaller input ${SECRET}.`,
      example: 'factorial(3) calls factorial(2).',
      question: 'Why must the base case exist?',
      conceptId: 'concept-b',
    };
    const first = tool(harness, record, 'learning.present', input, { callId: 'call-present-1' });
    expect(first.output.isError).toBeUndefined();
    expect(first.json).toMatchObject({
      ok: true,
      staged: true,
      terminal: true,
      created: true,
      step: {
        revision: 1,
        phase: 'awaiting_answer',
        reason: 'new',
        prompt: 'Why must the base case exist?',
        tutorRequest: {
          messageId: 'assistant-q-1',
          callId: 'call-present-1',
          modelId: MODEL_ID,
        },
      },
      effect: {
        kind: 'present',
        mode: 'explain',
        text: 'Recursion calls itself with a smaller input [redacted].',
        example: 'factorial(3) calls factorial(2).',
        question: 'Why must the base case exist?',
        assisted: false,
      },
    });
    expect(first.json.effect).not.toHaveProperty('tutorRequest');
    const duplicate = tool(harness, record, 'learning.present', input, {
      callId: 'call-present-1',
    });
    expect(duplicate.output.content).toBe(first.output.content);
    const conflicting = tool(harness, record, 'learning.present', {
      ...input,
      question: 'Another distinct question?',
    });
    expect(conflicting.output.isError).toBe(true);
    expect(conflicting.json).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(harness.store.list().sessions).toEqual([]);
    expect(harness.store.activeStudyStep('session-1')).toBeUndefined();

    const committed = harness.tutor.commit(record);
    expect(committed?.effect).toEqual(first.json.effect);
    expect(committed?.step).toMatchObject({
      conceptId: 'concept-b',
      prompt: 'Why must the base case exist?',
      phase: 'awaiting_answer',
      tutorRequest: {
        messageId: 'assistant-q-1',
        callId: 'call-present-1',
        modelId: MODEL_ID,
      },
    });
    expect(harness.tutor.commit(record)).toEqual(committed);
    const saved = commitTurn(harness, record, {
      learnerText: 'Teach me recursion',
      assistantText: 'Here is the question.',
      tutor: committed,
    });
    const transcript = harness.store.transcript('session-1');
    expect(transcript.messages.map((message) => message.role)).toEqual([
      'learner',
      'assistant',
      'study',
    ]);
    expect(transcript.activeStep).toMatchObject({
      id: committed?.step?.id,
      prompt: 'Why must the base case exist?',
      phase: 'awaiting_answer',
      tutorRequest: {
        messageId: 'assistant-q-1',
        callId: 'call-present-1',
        modelId: MODEL_ID,
      },
    });
    const assistant = transcript.messages[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(assistant.tutor).toEqual(first.json.effect);
    expect(saved.study?.message.step.prompt).toBe('Why must the base case exist?');
    harness.tutor.discard(record.id);
    expect(harness.tutor.commit(record)).toBeUndefined();
  } finally {
    harness.cleanup();
  }
});

test('review and diagnostic questions start awaiting_answer with the actual prompt and keep blind-review policy', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({
      id: 'review-concept',
      title: 'Closures',
      topic: 'js',
      reason: 'review',
      mastery: 'mastered',
      attemptCount: 2,
      description: 'Hidden reference',
    });
    const review = await createTutorQuestion(harness, {
      mode: 'question',
      conceptId: 'review-concept',
      text: 'Explain how closures capture variables.',
    });
    expect(review.json).toMatchObject({
      ok: true,
      terminal: true,
      created: true,
      step: { revision: 1, phase: 'awaiting_answer', reason: 'review' },
      effect: { kind: 'present', mode: 'question' },
    });
    expect(review.step).toMatchObject({
      id: review.step.id,
      prompt: 'Explain how closures capture variables.',
      mode: 'recall',
      phase: 'awaiting_answer',
    });
    expect(JSON.stringify(review.json)).not.toContain('Hidden reference');
    const reviewStep = harness.store.activeStudyStep('session-1')!;
    const explainRejected = tool(
      harness,
      makeRecord({
        intent: 'conversation',
        stepId: reviewStep.id,
        revision: reviewStep.revision,
      }),
      'learning.present',
      {
        mode: 'explain',
        stepId: reviewStep.id,
        revision: reviewStep.revision,
        text: 'Explanation',
        example: 'Example',
      },
    );
    expect(explainRejected.output.isError).toBe(true);
    const helpRecord = makeRecord({
      intent: 'conversation',
      stepId: reviewStep.id,
      revision: reviewStep.revision,
      sessionId: 'session-1',
    });
    const hint = tool(harness, helpRecord, 'learning.present', {
      mode: 'hint',
      stepId: reviewStep.id,
      revision: reviewStep.revision,
      text: `Think about lexical scope ${SECRET}.`,
      assisted: false,
    });
    expect(hint.json).toMatchObject({
      ok: true,
      terminal: true,
      staged: true,
      effect: { kind: 'present', mode: 'hint', assisted: true },
    });
    expect(harness.tutor.commit(helpRecord)?.effect).toEqual(hint.json.effect);
    expect(harness.store.getStudyStep(reviewStep.id)?.prompt).toBe(
      'Explain how closures capture variables.',
    );

    const otherSession = await createTutorQuestion(harness, {
      sessionId: 'diagnostic-session',
      mode: 'question',
      diagnostic: true,
      conceptId: 'review-concept',
      text: 'What does the diagnostic question ask?',
    });
    expect(otherSession.step).toMatchObject({
      mode: 'diagnostic',
      reason: 'diagnostic',
      phase: 'awaiting_answer',
      prompt: 'What does the diagnostic question ask?',
    });
    const diagnosticRejected = tool(
      harness,
      makeRecord({
        sessionId: 'diagnostic-session',
        intent: 'conversation',
        stepId: otherSession.step.id,
        revision: otherSession.step.revision,
      }),
      'learning.present',
      {
        mode: 'hint',
        stepId: otherSession.step.id,
        revision: otherSession.step.revision,
        text: 'Hint',
        example: 'Worked answer',
      },
    );
    expect(diagnosticRejected.output.isError).toBe(true);
  } finally {
    harness.cleanup();
  }
});

test('existing-step help never replaces the active question and supports targeted review alternatives and empty plans', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'concept-a', title: 'First', topic: 'cs' });
    const manual = await startManualStep(harness);
    const helpRecord = makeRecord({
      intent: 'conversation',
      stepId: manual.id,
      revision: manual.revision,
    });
    const questionOnExisting = tool(harness, helpRecord, 'learning.present', {
      mode: 'question',
      stepId: manual.id,
      revision: manual.revision,
      text: 'New question?',
    });
    expect(questionOnExisting.output.isError).toBe(true);
    const hint = tool(harness, helpRecord, 'learning.present', {
      mode: 'hint',
      stepId: manual.id,
      revision: manual.revision,
      text: 'Try a smaller input.',
    });
    expect(hint.json).toMatchObject({
      ok: true,
      staged: true,
      terminal: true,
      step: { id: manual.id, prompt: manual.prompt, phase: 'explaining' },
      effect: { kind: 'present', mode: 'hint', assisted: true },
    });
    expect(
      tool(harness, helpRecord, 'learning.present', {
        mode: 'hint',
        stepId: manual.id,
        revision: manual.revision + 1,
        text: 'Stale',
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, helpRecord, 'learning.present', {
        mode: 'hint',
        stepId: manual.id,
        revision: manual.revision,
        text: 'Hint',
        reference: 'forged',
      }).output.isError,
    ).toBe(true);

    harness.learning.concepts.get('concept-a')!.eligible = false;
    const emptyRecord = makeRecord({
      sessionId: 'empty-session',
      intent: 'conversation',
      create: true,
    });
    const empty = tool(harness, emptyRecord, 'learning.present', {
      mode: 'explain',
      text: 'Explanation',
      example: 'Example',
      question: 'Question?',
    });
    expect(empty.output.isError).toBe(true);
    expect(empty.json).toMatchObject({ ok: false, error: { code: 'conflict' } });
  } finally {
    harness.cleanup();
  }
});

test('program proposals from natural conversation are bounded, redacted, separate offers and never auto-apply', async () => {
  const harness = await makeHarness();
  try {
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      prompt: 'I need JavaScript for an interview in two weeks.',
    });
    expect(
      tool(harness, record, 'learning.present', { mode: 'program', goal: '   ' }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'program',
        goal: 'x'.repeat(8001),
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'program',
        goal: 'Learn JS',
        text: 'extra',
      }).output.isError,
    ).toBe(true);
    const offered = tool(harness, record, 'learning.present', {
      mode: 'program',
      goal: `Learn JS with ${SECRET} in two weeks`,
    });
    expect(offered.json).toMatchObject({
      ok: true,
      staged: true,
      terminal: true,
      effect: { kind: 'program', goal: 'Learn JS with [redacted] in two weeks' },
    });
    expect(harness.store.list().sessions).toEqual([]);
    const committed = harness.tutor.commit(record);
    expect(committed).toEqual({
      effect: { kind: 'program', goal: 'Learn JS with [redacted] in two weeks' },
    });
    expect(committed?.step).toBeUndefined();
    const saved = commitTurn(harness, record, {
      learnerText: 'I need JavaScript for an interview in two weeks.',
      assistantText: 'I can prepare a program offer.',
      tutor: committed,
    });
    expect(saved.messages[1]).toMatchObject({ role: 'assistant', tutor: committed?.effect });
    expect(harness.store.activeStudyStep('session-1')).toBeUndefined();
  } finally {
    harness.cleanup();
  }
});

test('response feedback loads the authorized submitted answer without a tool pair and conversation never gets it', async () => {
  const harness = await makeHarness();
  try {
    const answered = await answerTutorQuestion(harness, {
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    expect(answered.step).toMatchObject({
      phase: 'discussing',
      answer: PRIVATE_ANSWER,
      revision: 2,
    });

    const conversation = makeRecord({
      sessionId: 'session-1',
      intent: 'conversation',
      prompt: 'What should I review next?',
    });
    const conversationMessages = harness.tutor.prepare(conversation);
    expect(conversationMessages).toHaveLength(2);
    expect(conversationMessages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(JSON.stringify(conversationMessages)).not.toContain(PRIVATE_ANSWER);

    const response = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
      assistantMessageId: 'assistant-feedback-1',
    });
    const messages = harness.tutor.prepare(response);
    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(messages[1]).toEqual({ role: 'user', content: TUTOR_RESPONSE_TEXT });
    const system = messages[0]!.content;
    expect(system).toContain('"intent":"response"');
    expect(system).toContain('"answer":"Only the learner wrote this private answer"');
    expect(system).toContain('"callId":"call-question-');
    expect(system).toContain('"responseCallId"');
    expect(system).toContain('Check the reasoning separately from the conclusion');
    expect(system).toContain('Only the learner can confirm a rating');
    expect(system).not.toContain(SECRET);
    expect(messages.some((message) => message.role === 'tool')).toBe(false);

    expect(
      tool(harness, response, 'learning.propose_assessment', {
        stepId: answered.step.id,
        revision: answered.step.revision,
        outcome: 'partial',
        rationale: 'Correct conclusion, faulty reasoning',
        misconception: 'Treats a copy as a reference',
      }).json,
    ).toMatchObject({
      ok: true,
      staged: true,
      terminal: true,
      effect: {
        kind: 'assessment',
        stepId: answered.step.id,
        revision: answered.step.revision,
        outcome: 'partial',
        rationale: 'Correct conclusion, faulty reasoning',
        misconception: 'Treats a copy as a reference',
        assisted: false,
      },
    });
    expect(
      tool(harness, response, 'learning.propose_assessment', {
        stepId: answered.step.id,
        revision: answered.step.revision + 1,
        outcome: 'partial',
        rationale: 'Stale',
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, conversation, 'learning.propose_assessment', {
        stepId: answered.step.id,
        revision: answered.step.revision,
        outcome: 'partial',
        rationale: 'Not a response task',
      }).output.isError,
    ).toBe(true);
  } finally {
    harness.cleanup();
  }
});

test('response assessment commits only for the active saved revision and never confirms an outcome', async () => {
  const harness = await makeHarness();
  try {
    const answered = await answerTutorQuestion(harness, {
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    const response = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
    });
    const staged = tool(harness, response, 'learning.propose_assessment', {
      stepId: answered.step.id,
      revision: answered.step.revision,
      outcome: 'partial',
      rationale: 'Correct conclusion with wrong reasoning',
      misconception: 'Faulty inference',
    });
    expect(staged.json).toMatchObject({ ok: true, terminal: true, staged: true });
    const before = harness.store.getStudyStep(answered.step.id);
    const committed = harness.tutor.commit(response);
    expect(committed).toEqual({ effect: staged.json.effect });
    expect(harness.tutor.commit(response)).toEqual(committed);
    expect(harness.store.getStudyStep(answered.step.id)).toEqual(before);
    const saved = commitTurn(harness, response, {
      learnerText: TUTOR_RESPONSE_TEXT,
      assistantText: 'Correct conclusion, faulty reasoning.',
      tutor: committed,
    });
    expect(saved.messages[1]).toMatchObject({
      role: 'assistant',
      tutor: { kind: 'assessment', outcome: 'partial', assisted: false },
    });
    const transcript = harness.store.transcript('session-1');
    expect(transcript.activeStep).toMatchObject({
      id: answered.step.id,
      phase: 'discussing',
      revision: answered.step.revision,
      answer: PRIVATE_ANSWER,
    });

    const staleResponse = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
      assistantMessageId: 'assistant-feedback-stale',
    });
    const staleStaged = tool(harness, staleResponse, 'learning.propose_assessment', {
      stepId: answered.step.id,
      revision: answered.step.revision,
      outcome: 'correct',
      rationale: 'Looks right',
    });
    expect(staleStaged.output.isError).toBeUndefined();
    const revised = (
      await harness.study.studyAction({
        kind: 'reveal',
        sessionId: 'session-1',
        operationId: `op-${++taskCounter}`,
        stepId: answered.step.id,
        revision: answered.step.revision,
      })
    ).step!;
    expect(revised.revision).toBe(answered.step.revision + 1);
    expect(harness.tutor.commit(staleResponse)).toBeUndefined();
  } finally {
    harness.cleanup();
  }
});

test('response turns reject stale, mismatched, wrong-model and non-fixed prompts', async () => {
  const harness = await makeHarness();
  try {
    const answered = await answerTutorQuestion(harness, {
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    const cases = [
      { operationId: 'wrong-operation' },
      { modelId: 'local%2Fprovider/other-model' },
      { stepId: answered.step.id, revision: answered.step.revision + 1 },
      { stepId: 'other-step' },
    ];
    for (const overrides of cases) {
      const record = makeRecord({
        intent: 'response',
        stepId: 'stepId' in overrides ? overrides.stepId : answered.step.id,
        revision: 'revision' in overrides ? overrides.revision : answered.step.revision,
        operationId: 'operationId' in overrides ? overrides.operationId : answered.operationId,
        modelId: 'modelId' in overrides ? overrides.modelId : MODEL_ID,
        prompt: TUTOR_RESPONSE_TEXT,
      });
      expect(() => harness.tutor.prepare(record)).toThrow(GatewayError);
      expect(() => harness.tutor.tools(record)).toThrow(GatewayError);
    }
    const wrongPrompt = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
      prompt: 'Tell me the answer',
    });
    expect(() => harness.tutor.prepare(wrongPrompt)).toThrow(GatewayError);
  } finally {
    harness.cleanup();
  }
});

test('manual answerable steps can explicitly request feedback while answers without a review model stay manual', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'concept-a', title: 'Event loop', topic: 'js' });
    const manual = await startManualStep(harness, { sessionId: 'manual-session' });
    const withoutReview = await beginAndAnswer(harness, manual, {
      sessionId: 'manual-session',
      answer: PRIVATE_ANSWER,
    });
    const noReviewResponse = makeResponseRecord({
      sessionId: 'manual-session',
      step: withoutReview.step,
      operationId: withoutReview.operationId,
    });
    expect(() => harness.tutor.prepare(noReviewResponse)).toThrow(GatewayError);

    const manual2 = await startManualStep(harness, {
      sessionId: 'manual-review-session',
      conceptId: 'concept-a',
    });
    const withReview = await beginAndAnswer(harness, manual2, {
      sessionId: 'manual-review-session',
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    expect(withReview.step.tutorRequest).toBeUndefined();
    const response = makeResponseRecord({
      sessionId: 'manual-review-session',
      step: withReview.step,
      operationId: withReview.operationId,
    });
    const system = harness.tutor.prepare(response)[0]!.content;
    expect(system).toContain(PRIVATE_ANSWER);
    const staged = tool(harness, response, 'learning.propose_assessment', {
      stepId: withReview.step.id,
      revision: withReview.step.revision,
      outcome: 'correct',
      rationale: 'Accurate manual answer',
    });
    expect(staged.json).toMatchObject({ ok: true, staged: true, terminal: true });
    expect(harness.tutor.commit(response)?.effect).toMatchObject({
      kind: 'assessment',
      outcome: 'correct',
      assisted: false,
    });
  } finally {
    harness.cleanup();
  }
});

test('assessment proposals acknowledge prior assistance and response help never creates or replaces a question', async () => {
  const harness = await makeHarness();
  try {
    const answered = await answerTutorQuestion(harness, {
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    const helpResponse = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
      assistantMessageId: 'assistant-help-1',
    });
    const help = tool(harness, helpResponse, 'learning.present', {
      mode: 'hint',
      stepId: answered.step.id,
      revision: answered.step.revision,
      text: 'Consider what the lexical environment keeps.',
    });
    expect(help.json).toMatchObject({
      ok: true,
      terminal: true,
      staged: true,
      effect: { kind: 'present', mode: 'hint', assisted: true },
    });
    const helpCommitted = harness.tutor.commit(helpResponse);
    commitTurn(harness, helpResponse, {
      learnerText: TUTOR_RESPONSE_TEXT,
      assistantText: 'Hint given.',
      tutor: helpCommitted,
    });
    harness.tutor.discard(helpResponse.id);

    const assessmentResponse = makeResponseRecord({
      sessionId: 'session-1',
      step: answered.step,
      operationId: answered.operationId,
      assistantMessageId: 'assistant-assess-1',
    });
    const assessment = tool(harness, assessmentResponse, 'learning.propose_assessment', {
      stepId: answered.step.id,
      revision: answered.step.revision,
      outcome: 'partial',
      rationale: 'Better after the hint',
      assisted: false,
    });
    expect(assessment.json).toMatchObject({
      ok: true,
      effect: { kind: 'assessment', assisted: true },
    });
    expect(harness.tutor.commit(assessmentResponse)?.effect).toMatchObject({ assisted: true });

    const createOnResponse = tool(harness, assessmentResponse, 'learning.present', {
      mode: 'question',
      text: 'New question?',
    });
    expect(createOnResponse.output.isError).toBe(true);
    const programOnResponse = tool(harness, assessmentResponse, 'learning.present', {
      mode: 'program',
      goal: 'A new program',
    });
    expect(programOnResponse.output.isError).toBe(true);
  } finally {
    harness.cleanup();
  }
});

test('basic documents create new questions with derived safe fields and no raw authoring output', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({
      id: 'growth',
      title: 'Growth rates',
      topic: 'cs',
      reason: 'new',
      description: `Hidden reference ${SECRET}`,
    });
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      assistantMessageId: 'assistant-doc-1',
      prompt: 'Diagnose my growth knowledge.',
    });
    const system = harness.tutor.prepare(record)[0]!.content;
    expect(system).toContain('document:{version:1,source:"<Exercise>');
    expect(system).toContain('<Markdown>');
    expect(system).toContain('<Choice>');
    expect(system).toContain('&#123;');
    expect(system).not.toContain('Ordering');
    expect(system).not.toContain('Matching');
    expect(system).not.toContain('CodeTrace');

    const source =
      '<Exercise><Markdown>Which term grows more slowly?</Markdown><Choice label="Pick one"><Option id="linear-local">$n$</Option><Option id="log-local">$\\log n$</Option></Choice><Submit /></Exercise>';
    const input = {
      mode: 'question',
      diagnostic: true,
      text: 'Which term grows more slowly?',
      assisted: false,
      document: { version: 1, source },
    };
    const first = tool(harness, record, 'learning.present', input, { callId: 'call-doc-1' });
    expect(first.output.isError).toBeUndefined();
    expect(first.json).toMatchObject({
      ok: true,
      staged: true,
      terminal: true,
      created: true,
      step: {
        revision: 1,
        phase: 'awaiting_answer',
        mode: 'diagnostic',
        reason: 'diagnostic',
        prompt: 'Which term grows more slowly?',
      },
      effect: {
        kind: 'present',
        mode: 'question',
        text: 'Which term grows more slowly?',
        assisted: false,
      },
    });
    expect(first.json.step).not.toHaveProperty('document');
    expect(first.json.effect).not.toHaveProperty('document');
    const firstPayload = JSON.stringify(first.json);
    expect(firstPayload).not.toContain('<Exercise>');
    expect(firstPayload).not.toContain('linear-local');
    expect(firstPayload).not.toContain(SECRET);

    const duplicate = tool(harness, record, 'learning.present', input, {
      callId: 'call-doc-1',
    });
    expect(duplicate.output.content).toBe(first.output.content);
    const conflicting = tool(
      harness,
      record,
      'learning.present',
      {
        ...input,
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Which term grows more slowly?</Markdown><Input /><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-1' },
    );
    expect(conflicting.output.isError).toBe(true);
    expect(conflicting.json).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(harness.store.list().sessions).toEqual([]);

    const committed = harness.tutor.commit(record);
    const document = committed?.step?.tutorRequest?.document;
    expect(document).toBeDefined();
    expect(document).toMatchObject({ version: 1 });
    expect(document?.occurrenceId).toMatch(/^occ-/);
    expect(document?.blocks.map((block) => block.kind)).toEqual(['markdown', 'choice', 'submit']);
    const committedPayload = JSON.stringify(committed);
    expect(committedPayload).not.toContain('linear-local');
    expect(committedPayload).not.toContain(SECRET);
    expect(committedPayload).not.toContain('<Exercise>');
    const saved = commitTurn(harness, record, {
      learnerText: 'Diagnose my growth knowledge.',
      assistantText: 'Question follows.',
      tutor: committed,
    });
    expect(saved.study?.message.step.tutorRequest?.document).toEqual(document);
    expect(harness.store.activeStudyStep('session-1')?.tutorRequest?.document).toEqual(document);
  } finally {
    harness.cleanup();
  }
});

test('document presentations preserve blind phase rules, create distinct explain fields and reject malformed or misplaced documents', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'review-growth', title: 'Growth', topic: 'cs', reason: 'review' });
    harness.learning.add({
      id: 'recursion',
      title: 'Recursion',
      topic: 'cs',
      reason: 'new',
      eligible: true,
    });
    const blindRecord = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'blind-doc-session',
      assistantMessageId: 'assistant-blind-doc',
      prompt: 'Ask me a review question.',
    });
    const blindSource =
      '<Exercise><Markdown>Which term grows more slowly?</Markdown><Example>An example.</Example><Choice><Option id="a-local">$n$</Option><Option id="b-local">$\\log n$</Option></Choice><Submit /></Exercise>';
    const blind = tool(
      harness,
      blindRecord,
      'learning.present',
      {
        mode: 'question',
        document: { version: 1, source: blindSource },
      },
      { callId: 'call-blind-doc' },
    );
    expect(blind.output.isError).toBe(true);
    expect(toolErrorInfo(blind.json).message ?? '').toContain('worked explanation or example');
    expect(harness.store.activeStudyStep('blind-doc-session')).toBeUndefined();

    const explainRecord = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'explain-doc-session',
      assistantMessageId: 'assistant-explain-doc',
      prompt: 'Teach me recursion.',
    });
    const explainSource =
      '<Exercise><Markdown>Recursion calls itself with a smaller input.</Markdown><Example>factorial(3) calls factorial(2).</Example><Markdown>Why must a base case exist?</Markdown><Choice><Option id="a-local">To stop the calls.</Option><Option id="b-local">To add more calls.</Option></Choice><Submit /></Exercise>';
    const explain = tool(
      harness,
      explainRecord,
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        document: { version: 1, source: explainSource },
      },
      { callId: 'call-explain-doc' },
    );
    expect(explain.output.isError).toBeUndefined();
    expect(explain.json).toMatchObject({
      ok: true,
      effect: {
        mode: 'explain',
        text: 'Recursion calls itself with a smaller input.',
        example: 'factorial(3) calls factorial(2).',
        question: 'Why must a base case exist?',
      },
      step: { prompt: 'Why must a base case exist?' },
    });
    const explainEffect = jsonObject(explain.json.effect);
    expect(explainEffect.text).not.toBe(explainEffect.question);

    const duplicateRecord = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'duplicate-doc-session',
      assistantMessageId: 'assistant-duplicate-doc',
      prompt: 'Teach me recursion.',
    });
    const duplicate = tool(
      harness,
      duplicateRecord,
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Same text.</Markdown><Example>Worked example.</Example><Markdown>Same text.</Markdown><Choice><Option id="a-local">A</Option><Option id="b-local">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-duplicate-doc' },
    );
    expect(duplicate.output.isError).toBe(true);
    expect(toolErrorInfo(duplicate.json).message ?? '').toContain('distinct');

    const malformedRecord = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'malformed-doc-session',
      assistantMessageId: 'assistant-malformed-doc',
      prompt: 'Ask me something.',
    });
    const malformed = tool(
      harness,
      malformedRecord,
      'learning.present',
      {
        mode: 'question',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Which option? {expression}</Markdown><Choice><Option id="secret-local">A</Option><Option id="b-local">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-malformed-doc' },
    );
    expect(malformed.output.isError).toBe(true);
    const malformedError = toolErrorInfo(malformed.json).message ?? '';
    expect(malformedError.length).toBeLessThanOrEqual(512);
    expect(malformedError).not.toContain('secret-local');
    expect(malformedError).not.toContain('<Exercise>');
    expect(harness.tutor.commit(malformedRecord)).toBeUndefined();

    const hostile = tool(
      harness,
      malformedRecord,
      'learning.present',
      {
        mode: 'question',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Which is correct?</Markdown><Choice><Option id="a-local" correct="true">A</Option><Option id="b-local">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-hostile-doc' },
    );
    expect(hostile.output.isError).toBe(true);
    expect(toolErrorInfo(hostile.json).message ?? '').toContain('unknown attribute');
    expect(JSON.stringify(hostile.json)).not.toContain('correct');
    const aborted = tool(
      harness,
      malformedRecord,
      'learning.present',
      {
        mode: 'question',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Question?</Markdown><Choice><Option id="a-local">A</Option><Option id="b-local">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-aborted-doc', aborted: true },
    );
    expect(aborted.output.errorCode).toBe('tool_timeout');
    expect(harness.tutor.commit(malformedRecord)).toBeUndefined();

    harness.learning.add({ id: 'manual-doc', title: 'Manual', topic: 'cs' });
    const manual = await startManualStep(harness, {
      sessionId: 'existing-doc-session',
      conceptId: 'manual-doc',
    });
    const existingRecord = makeRecord({
      sessionId: 'existing-doc-session',
      intent: 'conversation',
      stepId: manual.id,
      revision: manual.revision,
      prompt: 'Help me.',
    });
    const existing = tool(
      harness,
      existingRecord,
      'learning.present',
      {
        mode: 'hint',
        stepId: manual.id,
        revision: manual.revision,
        document: { version: 1, source: explainSource },
      },
      { callId: 'call-existing-doc' },
    );
    expect(existing.output.isError).toBe(true);
    expect(toolErrorInfo(existing.json).message ?? '').toContain(
      'only create a new study question',
    );

    const activeRecord = makeRecord({
      sessionId: 'existing-doc-session',
      intent: 'conversation',
      create: true,
      prompt: 'Another question.',
    });
    const active = tool(
      harness,
      activeRecord,
      'learning.present',
      {
        mode: 'question',
        document: { version: 1, source: explainSource },
      },
      { callId: 'call-active-doc' },
    );
    expect(active.output.isError).toBe(true);
    expect(toolErrorInfo(active.json).code).toBe('conflict');
  } finally {
    harness.cleanup();
  }
});

test('document explain derivation requires visible Example and final Markdown question, rejects divergent compatibility and oversized fields', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({ id: 'recursion', title: 'Recursion', topic: 'cs', reason: 'new' });
    const makeExplainRecord = (sessionId: string, assistantMessageId: string) =>
      makeRecord({
        sessionId,
        intent: 'conversation',
        create: true,
        assistantMessageId,
        prompt: 'Teach me recursion.',
      });

    const singleMarkdown = tool(
      harness,
      makeExplainRecord('doc-single-session', 'assistant-doc-single'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Only one Markdown.</Markdown><Example>Worked example.</Example><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-single' },
    );
    expect(singleMarkdown.output.isError).toBe(true);
    expect(toolErrorInfo(singleMarkdown.json).message ?? '').toContain('final Markdown question');

    const noVisibleExample = tool(
      harness,
      makeExplainRecord('doc-no-example', 'assistant-doc-no-example'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        example: 'Invisible compatibility example.',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Explanation.</Markdown><Markdown>Why?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-no-example' },
    );
    expect(noVisibleExample.output.isError).toBe(true);
    const noExampleError = toolErrorInfo(noVisibleExample.json).message ?? '';
    expect(noExampleError).toContain('visible Example block');
    expect(noExampleError).not.toContain('Invisible compatibility example');

    const divergentQuestion = tool(
      harness,
      makeExplainRecord('doc-divergent-question', 'assistant-doc-divergent-question'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        question: 'A hidden question?',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Explanation.</Markdown><Example>Worked example.</Example><Markdown>Why?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-divergent-question' },
    );
    expect(divergentQuestion.output.isError).toBe(true);
    expect(toolErrorInfo(divergentQuestion.json).message ?? '').toContain('visible document');

    const divergentText = tool(
      harness,
      makeExplainRecord('doc-divergent-text', 'assistant-doc-divergent-text'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        text: 'A hidden explanation.',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Explanation.</Markdown><Example>Worked example.</Example><Markdown>Why?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-divergent-text' },
    );
    expect(divergentText.output.isError).toBe(true);
    expect(toolErrorInfo(divergentText.json).message ?? '').toContain('visible document');

    const matchingCompatibility = tool(
      harness,
      makeExplainRecord('doc-matching-fields', 'assistant-doc-matching-fields'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        text: 'Explanation.',
        example: 'Worked example.',
        question: 'Why?',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Explanation.</Markdown><Example>Worked example.</Example><Markdown>Why?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-matching-fields' },
    );
    expect(matchingCompatibility.output.isError).toBeUndefined();
    expect(matchingCompatibility.json).toMatchObject({
      ok: true,
      effect: {
        text: 'Explanation.',
        example: 'Worked example.',
        question: 'Why?',
      },
    });

    const browserRecord = makeExplainRecord('browser-doc-session', 'assistant-browser-doc');
    const browserDocument = tool(
      harness,
      browserRecord,
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Recursion calls itself with a smaller input.</Markdown><Example>factorial(3) calls factorial(2).</Example><Markdown>Why must a base case exist?</Markdown><Hint /><Reveal /><Answer label="Explain your reasoning" /><Submit /><Continue /></Exercise>',
        },
      },
      { callId: 'call-browser-doc' },
    );
    expect(browserDocument.output.isError).toBeUndefined();
    expect(browserDocument.json).toMatchObject({
      ok: true,
      created: true,
      effect: {
        text: 'Recursion calls itself with a smaller input.',
        example: 'factorial(3) calls factorial(2).',
        question: 'Why must a base case exist?',
      },
      step: { prompt: 'Why must a base case exist?' },
    });
    const browserCommitted = harness.tutor.commit(browserRecord);
    expect(
      browserCommitted?.step?.tutorRequest?.document?.blocks.map((block) => block.kind),
    ).toEqual([
      'markdown',
      'example',
      'markdown',
      'hint',
      'reveal',
      'answer',
      'submit',
      'continue',
    ]);

    const oversized = tool(
      harness,
      makeExplainRecord('doc-oversized-session', 'assistant-doc-oversized'),
      'learning.present',
      {
        mode: 'explain',
        conceptId: 'recursion',
        document: {
          version: 1,
          source: `<Exercise><Markdown>${'a'.repeat(3000)}</Markdown><Markdown>${'b'.repeat(3000)}</Markdown><Example>Worked example.</Example><Markdown>Why?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>`,
        },
      },
      { callId: 'call-doc-oversized' },
    );
    expect(oversized.output.isError).toBe(true);
    expect(toolErrorInfo(oversized.json).message ?? '').toContain('too long');

    const askNoVisibleExample = tool(
      harness,
      makeRecord({
        sessionId: 'doc-ask-session',
        intent: 'conversation',
        create: true,
        assistantMessageId: 'assistant-doc-ask',
        prompt: 'Ask me.',
      }),
      'learning.present',
      {
        mode: 'question',
        diagnostic: true,
        example: 'Hidden example.',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Question?</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
      },
      { callId: 'call-doc-ask' },
    );
    expect(askNoVisibleExample.output.isError).toBe(true);
    expect(toolErrorInfo(askNoVisibleExample.json).message ?? '').toContain(
      'requires a visible document value',
    );
  } finally {
    harness.cleanup();
  }
});

test('document presentations are rejected in feedback turns and malformed JSON shapes are bounded', async () => {
  const harness = await makeHarness();
  try {
    const answered = await answerTutorQuestion(harness, {
      sessionId: 'feedback-doc-session',
      answer: PRIVATE_ANSWER,
      reviewModelId: MODEL_ID,
    });
    const response = makeResponseRecord({
      sessionId: 'feedback-doc-session',
      step: answered.step,
      operationId: answered.operationId,
    });
    const rejected = tool(
      harness,
      response,
      'learning.present',
      {
        mode: 'explain',
        document: {
          version: 1,
          source: '<Exercise><Markdown>Question?</Markdown><Input /><Submit /></Exercise>',
        },
      },
      { callId: 'call-feedback-doc' },
    );
    expect(rejected.output.isError).toBe(true);
    expect(toolErrorInfo(rejected.json).code).toBe('invalid_request');
    expect(harness.tutor.commit(response)).toBeUndefined();

    const record = makeRecord({
      intent: 'conversation',
      create: true,
      assistantMessageId: 'assistant-shapes-doc',
      prompt: 'Ask me.',
    });
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'question',
        document: { version: 2, source: '<Exercise />' },
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'question',
        document: { version: 1, source: '', extra: true },
      }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'learning.present', {
        mode: 'question',
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Q</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /></Exercise>',
        },
        unknown: true,
      }).output.isError,
    ).toBe(true);
  } finally {
    harness.cleanup();
  }
});

test('widget discovery requires explicit route grants, client support and an unbound conversation, and never leaks unrelated definitions', async () => {
  const active: LearningWidgetContribution[] = [...FIRST_PARTY_LEARNING_WIDGETS];
  const harness = await makeHarness({}, { widgets: () => active });
  try {
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const widgets = ['ai-tutor/Ordering@1', 'ai-tutor/Matching@1', 'ai-tutor/CodeTrace@1'];
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      widgets,
      coreTools: extended,
    });
    const tools = harness.tutor.tools(record);
    expect(tools.map((entry) => entry.name)).toEqual(extended);
    for (const entry of tools.slice(-2)) {
      expect(entry.scope).toBe('learning.tutor');
      expect(entry.owner).toEqual({ kind: 'core' });
      expect(entry.group).toBe('core');
      expect(entry.requiredGrant).toBe('core');
      expect(entry.description).not.toContain('Ordering');
      expect(entry.description).not.toContain('CodeTrace');
    }
    const searched = tool(harness, record, 'ui.search', { query: 'ordering' });
    expect(searched.json).toMatchObject({
      ok: true,
      count: 1,
      truncated: false,
      matches: [
        {
          id: 'ai-tutor/Ordering@1',
          owner: 'ai-tutor',
          name: 'Ordering',
          version: 1,
          kind: 'ordering',
        },
      ],
    });
    const searchText = JSON.stringify(searched.json);
    expect(searchText).not.toContain('CodeTrace');
    expect(searchText).not.toContain('setTimeout');
    const described = tool(harness, record, 'ui.describe', { id: 'ai-tutor/Ordering@1' });
    expect(described.json).toMatchObject({
      ok: true,
      id: 'ai-tutor/Ordering@1',
      owner: 'ai-tutor',
      name: 'Ordering',
      version: 1,
      kind: 'ordering',
      events: ['selection.change'],
    });
    expect(String(described.json.example)).toContain('<Ordering');
    expect(JSON.stringify(described.json)).not.toContain('setTimeout');
    expect(JSON.stringify(described.json)).not.toContain('CodeTrace');
    const orderingSchema = jsonObject(described.json.schema);
    expect(orderingSchema).toMatchObject({
      element: 'Ordering',
      attributes: [
        { name: 'label', required: false },
        { name: 'widget', required: false, syntax: 'widget="ai-tutor/Ordering@1"' },
      ],
      options: { min: 2, max: 8 },
      targets: null,
      limits: {
        labelMaxLength: 4096,
        optionLabelMaxLength: 4096,
        textMaxLength: 4096,
        documentMaxBytes: 32768,
      },
    });
    expect(String(orderingSchema.children)).toContain('Option');
    expect(
      Array.isArray(orderingSchema.constraints) ? orderingSchema.constraints.join(' ') : '',
    ).toContain('Submit');
    const matching = tool(harness, record, 'ui.describe', { id: 'ai-tutor/Matching@1' });
    const matchingSchema = jsonObject(matching.json.schema);
    expect(matchingSchema).toMatchObject({
      element: 'Matching',
      targets: { min: 2, max: 8, cardinality: 'equal to Option count' },
    });
    expect(String(matchingSchema.children)).toContain('Target');
    const prompt = harness.tutor.prepare(record)[0]!.content;
    expect(prompt).toContain('Available tools:');
    expect(prompt).toContain('ui.search');
    expect(prompt).toContain('ui.describe');
    expect(prompt).not.toContain('Ordering');
    expect(prompt).not.toContain('Matching');
    expect(prompt).not.toContain('CodeTrace');
    expect(prompt).not.toContain('selection.change');
    expect(tool(harness, record, 'ui.describe', { id: 'ai-tutor/Unknown@1' }).json).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(tool(harness, record, 'ui.search', { query: '   ' }).output.isError).toBe(true);
    expect(
      tool(harness, record, 'ui.search', { query: 'ordering', extra: true }).output.isError,
    ).toBe(true);
    expect(
      tool(harness, record, 'ui.describe', { id: 'ai-tutor/Ordering@1', extra: true }).output
        .isError,
    ).toBe(true);

    const legacy = makeRecord({
      intent: 'conversation',
      widgets,
      coreTools: [...TUTOR_TOOL_NAMES],
    });
    expect(harness.tutor.tools(legacy).map((entry) => entry.name)).toEqual([...TUTOR_TOOL_NAMES]);
    const noWidgets = makeRecord({
      intent: 'conversation',
      widgets: [],
      coreTools: extended,
    });
    expect(harness.tutor.tools(noWidgets).map((entry) => entry.name)).toEqual([
      ...TUTOR_TOOL_NAMES,
    ]);
    const unsupported = makeRecord({
      intent: 'conversation',
      widgets: ['ai-tutor/Ordering@99'],
      coreTools: extended,
    });
    expect(harness.tutor.tools(unsupported).map((entry) => entry.name)).toEqual([
      ...TUTOR_TOOL_NAMES,
    ]);

    harness.learning.add({ id: 'active-concept', title: 'Active', topic: 'cs' });
    const step = await startManualStep(harness, {
      sessionId: 'discovery-active-session',
      conceptId: 'active-concept',
    });
    const withActive = makeRecord({
      sessionId: 'discovery-active-session',
      intent: 'conversation',
      widgets,
      coreTools: extended,
    });
    expect(harness.tutor.tools(withActive).map((entry) => entry.name)).toEqual([
      ...TUTOR_TOOL_NAMES,
    ]);
    const bound = makeRecord({
      sessionId: 'discovery-active-session',
      intent: 'conversation',
      stepId: step.id,
      revision: step.revision,
      widgets,
      coreTools: extended,
    });
    expect(harness.tutor.tools(bound).map((entry) => entry.name)).toEqual([...TUTOR_TOOL_NAMES]);

    const searchRegistration = tools.find((entry) => entry.name === 'ui.search')!;
    const describedBefore = tool(harness, record, 'ui.search', { query: 'matching' });
    expect(describedBefore.json.count).toBe(1);
    active.splice(0);
    expect(harness.tutor.tools(record).map((entry) => entry.name)).toEqual([...TUTOR_TOOL_NAMES]);
    const revoked = searchRegistration.execute(
      { query: 'ordering' },
      executionContext(record),
    ) as ToolExecutionOutput;
    expect(revoked.isError).toBe(true);
    expect(JSON.parse(revoked.content)).toMatchObject({
      ok: false,
      error: { code: 'permission_denied' },
    });
    harness.authorized.value = false;
    expect(harness.tutor.tools(record)).toEqual([]);
  } finally {
    harness.cleanup();
  }
});

test('specialist documents need both discovery grants and are rechecked at commit after revocation or interruption', async () => {
  const active: LearningWidgetContribution[] = [...FIRST_PARTY_LEARNING_WIDGETS];
  const harness = await makeHarness({}, { widgets: () => active });
  try {
    harness.learning.add({ id: 'ordering-concept', title: 'Ordering', topic: 'cs', reason: 'new' });
    const source =
      '<Exercise><Markdown>Order these steps.</Markdown><Ordering><Option id="a-local">Load</Option><Option id="b-local">Connect</Option></Ordering><Submit /></Exercise>';
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const makeDocumentRecord = (
      overrides: {
        coreTools?: boolean | string[];
        widgets?: string[];
        assistantMessageId?: string;
        sessionId?: string;
      } = {},
    ) =>
      makeRecord({
        intent: 'conversation',
        create: true,
        widgets: overrides.widgets ?? ['ai-tutor/Ordering@1'],
        ...(overrides.coreTools === undefined ? {} : { coreTools: overrides.coreTools }),
        assistantMessageId: overrides.assistantMessageId ?? 'assistant-spec-doc',
        sessionId: overrides.sessionId ?? 'specialist-doc-session',
        prompt: 'Order the steps.',
      });

    const legacyRecord = makeDocumentRecord();
    const legacy = tool(
      harness,
      legacyRecord,
      'learning.present',
      { mode: 'question', diagnostic: true, document: { version: 1, source } },
      { callId: 'call-spec-1' },
    );
    expect(legacy.output.isError).toBe(true);
    expect(legacy.json).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    expect(harness.tutor.commit(legacyRecord)).toBeUndefined();

    const singleRecord = makeDocumentRecord({
      coreTools: [...TUTOR_TOOL_NAMES, 'ui.search'],
    });
    const single = tool(
      harness,
      singleRecord,
      'learning.present',
      { mode: 'question', diagnostic: true, document: { version: 1, source } },
      { callId: 'call-spec-single' },
    );
    expect(single.output.isError).toBe(true);
    expect(single.json).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

    const unsupportedRecord = makeDocumentRecord({
      coreTools: extended,
      widgets: ['ai-tutor/Matching@1'],
    });
    const unsupported = tool(
      harness,
      unsupportedRecord,
      'learning.present',
      { mode: 'question', diagnostic: true, document: { version: 1, source } },
      { callId: 'call-spec-unsupported' },
    );
    expect(unsupported.output.isError).toBe(true);
    expect(toolErrorInfo(unsupported.json).code).toBe('invalid_request');

    const record = makeDocumentRecord({ coreTools: extended });
    const staged = tool(
      harness,
      record,
      'learning.present',
      { mode: 'question', diagnostic: true, document: { version: 1, source } },
      { callId: 'call-spec-ok' },
    );
    expect(staged.output.isError).toBeUndefined();
    expect(staged.json).toMatchObject({
      ok: true,
      staged: true,
      created: true,
      step: { prompt: 'Order these steps.' },
    });
    expect(JSON.stringify(staged.json)).not.toContain('a-local');
    expect(JSON.stringify(staged.json)).not.toContain('<Ordering>');

    record.routeSnapshot.toolPolicy.coreTools = [...TUTOR_TOOL_NAMES];
    expect(harness.tutor.commit(record)).toBeUndefined();
    record.routeSnapshot.toolPolicy.coreTools = extended;

    active.splice(0);
    expect(harness.tutor.commit(record)).toBeUndefined();
    active.push(...FIRST_PARTY_LEARNING_WIDGETS);

    record.request.chat!.tutor!.widgets = ['ai-tutor/Matching@1'];
    expect(harness.tutor.commit(record)).toBeUndefined();
    record.request.chat!.tutor!.widgets = ['ai-tutor/Ordering@1'];

    record.status = 'cancelled';
    expect(harness.tutor.commit(record)).toBeUndefined();
    record.status = 'succeeded';

    harness.authorized.value = false;
    expect(harness.tutor.commit(record)).toBeUndefined();
    harness.authorized.value = true;

    const committed = harness.tutor.commit(record);
    expect(committed?.step?.tutorRequest?.document?.blocks).toMatchObject([
      { kind: 'markdown', text: 'Order these steps.' },
      {
        kind: 'ordering',
        label: 'Order the items',
        widget: { owner: 'ai-tutor', name: 'Ordering', version: 1 },
      },
      { kind: 'submit' },
    ]);
    const committedPayload = JSON.stringify(committed);
    expect(committedPayload).not.toContain('a-local');
    expect(committedPayload).not.toContain('<Ordering>');
    expect(committedPayload).not.toContain(source);
  } finally {
    harness.cleanup();
  }
});

test('custom named widget registrations use the widget attribute and recheck kinds at commit', async () => {
  const active: LearningWidgetContribution[] = [...FIRST_PARTY_LEARNING_WIDGETS];
  const pairing: LearningWidgetContribution = {
    owner: 'demo',
    name: 'Pairing',
    version: 1,
    kind: 'matching',
    description: 'Pair each item with one target.',
    example:
      '<Matching widget="demo/Pairing@1"><Option id="a">A</Option><Option id="b">B</Option><Target id="x">X</Target><Target id="y">Y</Target></Matching>',
    events: ['selection.change'],
    fallback: 'Write matching pairs manually.',
  };
  active.push(pairing);
  const harness = await makeHarness({}, { widgets: () => active });
  try {
    harness.learning.add({ id: 'matching-concept', title: 'Matching', topic: 'cs', reason: 'new' });
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'custom-widget-session',
      assistantMessageId: 'assistant-custom-widget',
      widgets: ['demo/Pairing@1'],
      coreTools: extended,
      prompt: 'Match the items.',
    });
    const described = tool(harness, record, 'ui.describe', { id: 'demo/Pairing@1' });
    expect(described.json).toMatchObject({
      ok: true,
      id: 'demo/Pairing@1',
      kind: 'matching',
      schema: {
        element: 'Matching',
        attributes: [
          { name: 'label', required: false },
          {
            name: 'widget',
            required: true,
            value: 'demo/Pairing@1',
            syntax: 'widget="demo/Pairing@1"',
          },
        ],
        targets: { min: 2, max: 8, cardinality: 'equal to Option count' },
      },
    });

    const source =
      '<Exercise><Markdown>Match each term.</Markdown><Matching widget="demo/Pairing@1"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="x-local">X</Target><Target id="y-local">Y</Target></Matching><Submit /></Exercise>';
    const staged = tool(
      harness,
      record,
      'learning.present',
      { mode: 'question', diagnostic: true, document: { version: 1, source } },
      { callId: 'call-custom-widget' },
    );
    expect(staged.output.isError).toBeUndefined();
    expect(staged.json).toMatchObject({
      ok: true,
      created: true,
      step: { prompt: 'Match each term.' },
    });

    const wrongKind = tool(
      harness,
      makeRecord({
        intent: 'conversation',
        create: true,
        sessionId: 'wrong-kind-session',
        widgets: ['demo/Pairing@1'],
        coreTools: extended,
        prompt: 'Match the items.',
      }),
      'learning.present',
      {
        mode: 'question',
        diagnostic: true,
        document: {
          version: 1,
          source:
            '<Exercise><Markdown>Order?</Markdown><Ordering widget="demo/Pairing@1"><Option id="a-local">A</Option><Option id="b-local">B</Option></Ordering><Submit /></Exercise>',
        },
      },
      { callId: 'call-wrong-kind' },
    );
    expect(wrongKind.output.isError).toBe(true);
    expect(toolErrorInfo(wrongKind.json).message ?? '').toContain('does not match');

    active.splice(0, active.length, { ...pairing, kind: 'ordering' });
    expect(harness.tutor.commit(record)).toBeUndefined();
    active.splice(0, active.length, ...FIRST_PARTY_LEARNING_WIDGETS, pairing);
    const committed = harness.tutor.commit(record);
    expect(committed?.step?.tutorRequest?.document?.blocks).toMatchObject([
      { kind: 'markdown', text: 'Match each term.' },
      {
        kind: 'matching',
        widget: { owner: 'demo', name: 'Pairing', version: 1 },
      },
      { kind: 'submit' },
    ]);
  } finally {
    harness.cleanup();
  }
});

test('paid response context includes bounded readable options and canonical selection answer without document tree or opaque ids', async () => {
  const harness = await makeHarness();
  try {
    harness.learning.add({
      id: 'response-growth',
      title: 'Growth rates',
      topic: 'cs',
      reason: 'review',
      description: `Reference ${SECRET}`,
    });
    const record = makeRecord({
      intent: 'conversation',
      create: true,
      sessionId: 'response-doc-session',
      assistantMessageId: 'assistant-response-doc',
      prompt: 'Ask me a review question.',
    });
    const source =
      '<Exercise><Markdown>Which term grows more slowly?</Markdown><Choice label="Pick one"><Option id="linear-local">$n$</Option><Option id="log-local">$\\log n$</Option></Choice><Submit /></Exercise>';
    const staged = tool(
      harness,
      record,
      'learning.present',
      {
        mode: 'question',
        conceptId: 'response-growth',
        document: { version: 1, source },
      },
      { callId: 'call-response-doc' },
    );
    expect(staged.output.isError).toBeUndefined();
    const committed = harness.tutor.commit(record);
    commitTurn(harness, record, {
      learnerText: 'Ask me a review question.',
      assistantText: 'Question follows.',
      tutor: committed,
    });
    harness.tutor.discard(record.id);
    const step = harness.store.activeStudyStep('response-doc-session');
    expect(step?.tutorRequest?.document).toBeDefined();
    const document = step!.tutorRequest!.document!;
    const choice = document.blocks.find((block) => block.kind === 'choice');
    if (choice?.kind !== 'choice') throw new Error('Expected choice block.');
    const operationId = `answer-${++taskCounter}`;
    const answered = (
      await harness.study.studyAction({
        kind: 'answer',
        sessionId: 'response-doc-session',
        operationId,
        stepId: step!.id,
        revision: step!.revision,
        answer: '',
        selection: [choice.options[1]!.id],
        reviewModelId: MODEL_ID,
      })
    ).step!;
    expect(answered.selection).toEqual([choice.options[1]!.id]);
    expect(answered.answer).toBe('2. $\\log n$');

    const response = makeResponseRecord({
      sessionId: 'response-doc-session',
      step: answered,
      operationId,
      assistantMessageId: 'assistant-response-feedback',
    });
    const messages = harness.tutor.prepare(response);
    expect(messages.map((message) => message.role)).toEqual(['system', 'user']);
    const system = messages[0]!.content;
    const context = JSON.parse(system.split('Phase-safe tutoring context (JSON):\n')[1]!);
    expect(context.activeStep.documentText).toContain('Which term grows more slowly?');
    expect(context.activeStep.documentText).toContain('$\\log n$');
    expect(context.activeStep.answer).toBe('2. $\\log n$');
    expect(context.activeStep.tutorRequest).toEqual({
      messageId: 'assistant-response-doc',
      callId: 'call-response-doc',
      modelId: MODEL_ID,
    });
    expect(context.activeStep.tutorRequest).not.toHaveProperty('document');
    expect(context.activeStep).not.toHaveProperty('selection');
    expect(system).not.toContain(document.occurrenceId);
    expect(system).not.toContain(choice.id);
    expect(system).not.toContain(choice.options[0]!.id);
    expect(system).not.toContain('linear-local');
    expect(system).not.toContain('<Exercise>');
    expect(system).not.toContain(SECRET);

    const conversation = makeRecord({
      sessionId: 'response-doc-session',
      intent: 'conversation',
      prompt: 'What should I review next?',
    });
    const conversationSystem = harness.tutor.prepare(conversation)[0]!.content;
    expect(conversationSystem).not.toContain('2. $\\log n$');
    const conversationContext = JSON.parse(
      conversationSystem.split('Phase-safe tutoring context (JSON):\n')[1]!,
    );
    expect(conversationContext.activeStep).not.toHaveProperty('documentText');
    expect(conversationContext.activeStep).not.toHaveProperty('answer');
    expect(conversationContext.activeStep).not.toHaveProperty('selection');
  } finally {
    harness.cleanup();
  }
});
