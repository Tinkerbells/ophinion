import { describe, expect, test } from 'vitest';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import type {
  ExerciseDraft,
  ExercisePin,
  JsonValue,
  TaskRecord,
  TaskSubmitRequest,
  TaskUsage,
} from '@ophinion/protocol/llm';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import type { ExerciseBank } from './exercise-bank.js';
import {
  ExerciseGenerationService,
  type ExerciseGenerationAction,
  type ExerciseGenerationGatewayPort,
  type ExerciseGenerationLearningPort,
  type ExerciseGenerationServiceOptions,
} from './exercise-generation.js';
import { exerciseGenerationModule } from './exercise-generation-schema.js';
import { GatewayError } from './errors.js';

const SECRET = 'super-secret-value';
const MODEL_ID = 'cfg-1/model-a';
const CONCEPT_ID = 'concept-1';
const SESSION_ID = 'session-1';

function usage(): TaskUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    costKnown: false,
  };
}

function concept(overrides: Partial<LearningConceptView> = {}): LearningConceptView {
  return {
    id: CONCEPT_ID,
    title: 'Closures',
    topic: 'javascript',
    description: 'Explain how closures capture bindings.',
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

function draft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: CONCEPT_ID,
    mode: 'recall',
    format: 'choice',
    prompt: 'Which value is logged?',
    options: ['1', '2'],
    key: [2],
    reference: 'The second option is logged.',
    ...overrides,
  };
}

interface GenerateCall {
  operationId: string;
  drafts: ExerciseDraft[];
  oneOff: boolean;
  sessionId?: string;
}

interface Harness {
  db: DaemonDatabase;
  service: ExerciseGenerationService;
  tasks: Map<string, TaskRecord>;
  submitCalls: Array<{ callerId: string; request: TaskSubmitRequest }>;
  generateCalls: GenerateCall[];
  setConcept(next: LearningConceptView | null): void;
  setVersion(next: string | undefined): void;
  setConsent(next: string | undefined): void;
  setBankGenerate(fn: ((call: GenerateCall) => ExercisePin[]) | undefined): void;
  setCancelError(error: unknown): void;
  setSubmitError(error: unknown): void;
  succeedTask(taskId: string, value: unknown, options?: { structured?: boolean }): void;
  succeedTaskText(taskId: string, text: string): void;
  failTask(taskId: string, code: string): void;
  cancelTaskDirect(taskId: string): void;
  row(jobId: string): Record<string, unknown> | undefined;
}

async function createHarness(
  options: Pick<ExerciseGenerationServiceOptions, 'criteria'> = {},
): Promise<Harness> {
  const db = await openDaemonDatabase({
    path: ':memory:',
    modules: [exerciseGenerationModule],
  });
  const tasks = new Map<string, TaskRecord>();
  const submitCalls: Array<{ callerId: string; request: TaskSubmitRequest }> = [];
  const generateCalls: GenerateCall[] = [];
  let taskCounter = 1;
  let pinCounter = 1;
  let currentConcept: LearningConceptView | null = concept();
  let currentVersion: string | undefined = 'concept-v1';
  let currentConsent: string | undefined = 'consent-1';
  let cancelError: unknown;
  let submitError: unknown;
  let bankGenerate: ((call: GenerateCall) => ExercisePin[]) | undefined;

  const gateway: ExerciseGenerationGatewayPort = {
    async submitTask(callerId, request) {
      if (submitError !== undefined) throw submitError;
      submitCalls.push({
        callerId,
        request: {
          ...request,
          messages: request.messages.map((message) => ({ ...message })),
        },
      });
      const id = `task-${taskCounter++}`;
      const now = new Date().toISOString();
      const record: TaskRecord = {
        id,
        callerId,
        idempotencyKey: request.idempotencyKey,
        payloadHash: 'hash',
        purpose: request.purpose,
        request: { ...request } as TaskRecord['request'],
        routeSnapshot: {
          configId: request.route?.configId ?? 'cfg-1',
          providerType: 'test-provider',
          model: request.route?.model ?? 'model-a',
          toolPolicy: { preapproved: [], unmatched: 'deny' },
          fallbacks: [],
        },
        budget: request.budget,
        deadlineAt: request.deadlineAt,
        status: 'queued',
        attempts: 0,
        createdAt: now,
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
      if (cancelError !== undefined) throw cancelError;
      const record = tasks.get(taskId);
      if (!record || record.callerId !== callerId) {
        throw new GatewayError({ code: 'not_found', message: 'Task was not found' });
      }
      const next: TaskRecord = {
        ...record,
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
      };
      tasks.set(taskId, next);
      return { taskId, status: 'cancelled', cancelled: true };
    },
    taskStore: { list: () => [...tasks.values()] },
  };

  const bank = {
    generate(
      operationId: string,
      drafts: ExerciseDraft[],
      oneOff: boolean,
      sessionId?: string,
    ): ExercisePin[] {
      const call: GenerateCall = {
        operationId,
        drafts: structuredClone(drafts),
        oneOff,
        ...(sessionId === undefined ? {} : { sessionId }),
      };
      generateCalls.push(call);
      if (bankGenerate !== undefined) return bankGenerate(call);
      return drafts.map(() => ({ questionId: `q-${pinCounter++}`, questionRevision: 1 }));
    },
  } as unknown as ExerciseBank;

  const learning: ExerciseGenerationLearningPort = {
    conceptView: (conceptId) => (conceptId === CONCEPT_ID ? currentConcept : null),
    studyConceptVersion: (conceptId) => (conceptId === CONCEPT_ID ? currentVersion : undefined),
  };

  const service = new ExerciseGenerationService({
    database: db,
    gateway,
    bank,
    learning,
    consentId: (modelId) => (modelId === MODEL_ID ? currentConsent : undefined),
    redactText: (text) => text.split(SECRET).join('[redacted]'),
    ...(options.criteria === undefined ? {} : { criteria: options.criteria }),
  });

  const harness: Harness = {
    db,
    service,
    tasks,
    submitCalls,
    generateCalls,
    setConcept(next) {
      currentConcept = next;
    },
    setVersion(next) {
      currentVersion = next;
    },
    setConsent(next) {
      currentConsent = next;
    },
    setBankGenerate(fn) {
      bankGenerate = fn;
    },
    setCancelError(error) {
      cancelError = error;
    },
    setSubmitError(error) {
      submitError = error;
    },
    succeedTask(taskId, value, taskOptions = {}) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
        result: {
          text: JSON.stringify(value),
          ...(taskOptions.structured === false
            ? {}
            : { structured: value as unknown as JsonValue }),
          usage: usage(),
        },
        error: null,
      });
    },
    succeedTaskText(taskId, text) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
        result: { text, usage: usage() },
        error: null,
      });
    },
    failTask(taskId, code) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: { code: code as never, message: 'failed', retryable: false },
      });
    },
    cancelTaskDirect(taskId) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`missing task ${taskId}`);
      tasks.set(taskId, {
        ...task,
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
      });
    },
    row(jobId) {
      return db.read((sql) =>
        sql.get<Record<string, unknown>>('SELECT * FROM exercise_generations WHERE id = ?', jobId),
      );
    },
  };
  return harness;
}

function generateAction(
  overrides: Partial<Extract<ExerciseGenerationAction, { kind: 'generate' }>> = {},
): ExerciseGenerationAction {
  return {
    kind: 'generate',
    sessionId: SESSION_ID,
    operationId: 'op-1',
    conceptId: CONCEPT_ID,
    mode: 'recall',
    modelId: MODEL_ID,
    count: 2,
    oneOff: false,
    consent: true,
    ...overrides,
  } as ExerciseGenerationAction;
}

function jobAction(
  kind: 'job' | 'cancelJob',
  jobId: string,
  overrides: { sessionId?: string; operationId?: string } = {},
): ExerciseGenerationAction {
  return {
    kind,
    sessionId: overrides.sessionId ?? SESSION_ID,
    operationId: overrides.operationId ?? 'op-1',
    jobId,
  } as ExerciseGenerationAction;
}

async function expectGatewayError(
  promise: Promise<unknown>,
  expected: { code: string; message?: string },
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GatewayError);
  expect((caught as GatewayError).code).toBe(expected.code);
  if (expected.message !== undefined) {
    expect((caught as GatewayError).message).toBe(expected.message);
  }
}

function texts(messages: TaskSubmitRequest['messages']): string {
  return messages.map((message) => message.content).join('\n');
}

describe('exercise generation submission', () => {
  test('submits one bounded tool-free task with internal caller and safe prompt', async () => {
    const h = await createHarness();
    try {
      h.setConcept(concept({ title: `Closures ${SECRET}`, description: `About ${SECRET}` }));
      const result = await h.service.action(generateAction());
      expect(result.job).toMatchObject({ status: 'queued', oneOff: false });
      expect(result.job?.pins).toBeUndefined();
      expect(result.job?.jobId).toBeTypeOf('string');
      expect(h.submitCalls).toHaveLength(1);
      const call = h.submitCalls[0]!;
      expect(call.callerId).toBe('ophinion.exercise-generation');
      expect(call.request).toMatchObject({
        purpose: 'exercise-generation',
        route: { configId: 'cfg-1', model: 'model-a' },
        budget: { maxWallMs: 120_000 },
      });
      expect(call.request.tools).toBeUndefined();
      expect(call.request.toolPolicy).toBeUndefined();
      expect(call.request.workspace).toBeUndefined();
      expect(call.request.responseSchema).toBeUndefined();
      const prompt = texts(call.request.messages);
      expect(prompt).toContain('Exercise generation request:');
      expect(prompt).toContain('"count":2');
      expect(prompt).toContain('"oneOff":false');
      expect(prompt).toContain('[redacted]');
      expect(prompt).not.toContain(SECRET);
      expect(prompt).toContain('Candidate JSON grammar');
      expect(prompt).toContain('"candidates":[{');
      expect(prompt).toContain('Unknown fields are forbidden.');
      expect(prompt).toContain('source: forbidden');
      expect(prompt).toContain('ordering requires one index per option');
      expect(prompt).not.toContain('Do not include a source locator');
      const row = h.row(result.job!.jobId);
      expect(row).toMatchObject({
        session_id: SESSION_ID,
        operation_id: 'op-1',
        status: 'queued',
        one_off: 0,
        count: 2,
        task_id: 'task-1',
      });
      expect(JSON.stringify(row)).not.toContain(SECRET);
      expect(row?.pins_json).toBeNull();
    } finally {
      h.db.close();
    }
  });

  test('is idempotent per session and operation and rejects payload reuse', async () => {
    const h = await createHarness();
    try {
      const first = await h.service.action(generateAction());
      const replay = await h.service.action(generateAction());
      expect(replay.job).toEqual(first.job);
      expect(h.submitCalls).toHaveLength(1);
      await expectGatewayError(h.service.action(generateAction({ count: 1 })), {
        code: 'conflict',
      });
      expect(h.submitCalls).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('rejects missing consent, invalid actions, missing concept and unavailable mode before queueing', async () => {
    const h = await createHarness({
      criteria: (mode) => (mode === 'recall' ? 'Check retrieval of the key idea.' : undefined),
    });
    try {
      h.setConsent(undefined);
      await expectGatewayError(h.service.action(generateAction()), {
        code: 'unauthorized',
        message: 'Exercise generation requires lesson consent for this model.',
      });
      h.setConsent('consent-1');
      await expectGatewayError(h.service.action(generateAction({ consent: false as never })), {
        code: 'invalid_request',
      });
      await expectGatewayError(h.service.action(generateAction({ count: 5 })), {
        code: 'invalid_request',
      });
      await expectGatewayError(h.service.action(generateAction({ oneOff: true, count: 2 })), {
        code: 'invalid_request',
      });
      await expectGatewayError(h.service.action(generateAction({ modelId: 'not-a-route' })), {
        code: 'invalid_request',
      });
      await expectGatewayError(h.service.action(generateAction({ mode: 'explain' })), {
        code: 'unsupported',
      });
      h.setConcept(null);
      await expectGatewayError(h.service.action(generateAction()), {
        code: 'not_found',
        message: 'Concept was not found.',
      });
      await expectGatewayError(
        h.service.action({ kind: 'start', sessionId: SESSION_ID, operationId: 'op' } as never),
        { code: 'invalid_request' },
      );
      expect(h.submitCalls).toEqual([]);
      const count = h.db.read((sql) =>
        sql.get<{ count: number }>('SELECT count(*) AS count FROM exercise_generations'),
      );
      expect(count?.count).toBe(0);
    } finally {
      h.db.close();
    }
  });

  test('includes installed mode criteria as bounded redacted guidance', async () => {
    const h = await createHarness({
      criteria: (mode) => (mode === 'recall' ? `Ask for why ${SECRET}` : undefined),
    });
    try {
      await h.service.action(generateAction());
      const prompt = texts(h.submitCalls[0]!.request.messages);
      expect(prompt).toContain('modeCriteria');
      expect(prompt).toContain('Ask for why [redacted]');
      expect(prompt).not.toContain(SECRET);
    } finally {
      h.db.close();
    }
  });

  test('surfaces provider submission failure as a bounded error and failed job', async () => {
    const h = await createHarness();
    try {
      h.setSubmitError(
        new GatewayError({
          code: 'provider_not_configured',
          message: 'No provider is configured',
        }),
      );
      await expectGatewayError(h.service.action(generateAction()), {
        code: 'provider_not_configured',
        message: 'No provider is configured',
      });
      const row = h.db.read((sql) =>
        sql.get<Record<string, unknown>>(
          'SELECT status, notice, pins_json FROM exercise_generations',
        ),
      );
      expect(row).toEqual({
        status: 'failed',
        notice: 'Exercise generation failed.',
        pins_json: null,
      });
      expect(h.submitCalls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
});

describe('exercise generation completion', () => {
  test('completes a job with validated redacted drafts and bounded notice', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction());
      const jobId = submitted.job!.jobId;
      h.succeedTask('task-1', {
        candidates: [
          draft({ prompt: `Which value is logged ${SECRET}?` }),
          draft({ prompt: 'Which value is logged   [redacted]?' }),
          draft({ format: 'choice', options: ['a', 'a'], key: [1], prompt: 'Bad options' }),
          draft({
            format: 'choice',
            options: ['a', 'b'],
            key: [1],
            prompt: 'Malformed <script>alert(1)</script>',
          }),
          draft({ conceptId: 'other-concept', prompt: 'Wrong concept' }),
        ],
      });
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job).toMatchObject({
        jobId,
        status: 'ready',
        oneOff: false,
        pins: [{ questionId: 'q-1', questionRevision: 1 }],
      });
      expect(ready.job?.notice).toContain('rejected');
      expect(JSON.stringify(ready.job)).not.toContain('Which value');
      expect(h.generateCalls).toHaveLength(1);
      const call = h.generateCalls[0]!;
      expect(call.operationId).toBe(`exercise-generation:${jobId}`);
      expect(call.oneOff).toBe(false);
      expect(call.sessionId).toBeUndefined();
      // Same-fingerprint second candidate is rejected; only the first is persisted.
      expect(call.drafts).toEqual([draft({ prompt: 'Which value is logged [redacted]?' })]);
      expect(JSON.stringify(call.drafts)).not.toContain(SECRET);
      const again = await h.service.action(jobAction('job', jobId));
      expect(again.job).toEqual(ready.job);
      expect(h.generateCalls).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps valid candidates after malformed and repeated entries with no schema repair', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction({ count: 2 }));
      const jobId = submitted.job!.jobId;
      h.succeedTask('task-1', {
        candidates: [
          draft({ format: 'choice', options: ['a', 'b'], key: [9], prompt: 'Bad key' }),
          draft({ prompt: 'Valid one' }),
          draft({ prompt: 'Valid one' }),
          draft({ prompt: 'Valid two' }),
        ],
      });
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job).toMatchObject({
        status: 'ready',
        pins: [
          { questionId: 'q-1', questionRevision: 1 },
          { questionId: 'q-2', questionRevision: 1 },
        ],
      });
      expect(ready.job?.notice).toBe('2 generated candidates were rejected.');
      expect(h.generateCalls).toHaveLength(1);
      expect(h.generateCalls[0]?.drafts.map((entry) => entry.prompt)).toEqual([
        'Valid one',
        'Valid two',
      ]);
      expect(h.submitCalls.every((call) => call.request.responseSchema === undefined)).toBe(true);
      expect(h.submitCalls).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps a valid candidate after malformed entries when only one is requested', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction({ count: 1 }));
      const jobId = submitted.job!.jobId;
      h.succeedTask('task-1', {
        candidates: [
          { ...draft(), mode: 'diagnostic', prompt: 'Wrong mode' },
          draft({ prompt: 'Valid answer' }),
          draft({ prompt: 'Repeated answer' }),
        ],
      });
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job?.status).toBe('ready');
      expect(ready.job?.pins).toEqual([{ questionId: 'q-1', questionRevision: 1 }]);
      expect(h.generateCalls[0]?.drafts.map((entry) => entry.prompt)).toEqual(['Valid answer']);
      expect(h.generateCalls[0]?.drafts).toHaveLength(1);
      expect(ready.job?.notice).toBe('2 generated candidates were rejected.');
      expect(h.submitCalls[0]?.request.responseSchema).toBeUndefined();
    } finally {
      h.db.close();
    }
  });

  test('bounds candidate inspection to the four-candidate contract cap', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction({ count: 2 }));
      const jobId = submitted.job!.jobId;
      h.succeedTask('task-1', {
        candidates: [
          draft({ prompt: 'One' }),
          draft({ prompt: 'Two' }),
          draft({ prompt: 'Three' }),
          draft({ prompt: 'Four' }),
          draft({ prompt: 'Five' }),
        ],
      });
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job?.status).toBe('ready');
      expect(ready.job?.pins).toHaveLength(2);
      expect(ready.job?.notice).toBe('3 generated candidates were rejected.');
      expect(h.generateCalls[0]?.drafts.map((entry) => entry.prompt)).toEqual(['One', 'Two']);
    } finally {
      h.db.close();
    }
  });

  test('drops duplicate prompts that differ only in whitespace', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction({ count: 2 }));
      const jobId = submitted.job!.jobId;
      h.succeedTask('task-1', {
        candidates: [
          draft({
            format: 'answer',
            options: undefined,
            key: undefined,
            prompt: 'Explain closures.',
          }),
          draft({
            format: 'answer',
            options: undefined,
            key: undefined,
            prompt: '  Explain   closures. ',
          }),
        ],
      });
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job?.status).toBe('ready');
      expect(ready.job?.pins).toHaveLength(1);
      expect(h.generateCalls[0]?.drafts).toHaveLength(1);
      expect(ready.job?.notice).toContain('1 generated candidate was rejected.');
    } finally {
      h.db.close();
    }
  });

  test('fails safely when every candidate is malformed, duplicated with source claim or schema-invalid', async () => {
    const h = await createHarness();
    try {
      const cases: unknown[] = [
        { not: 'candidates' },
        { candidates: [] },
        {
          candidates: [
            draft({
              format: 'answer',
              options: undefined,
              key: undefined,
              source: 'Real interview',
            } as never),
            draft({ format: 'choice', options: ['a', 'b'], key: [3] }),
            draft({ format: 'ordering', options: ['a', 'b'], key: [1, 1] }),
            draft({ format: 'multiChoice', options: ['a', 'b'], key: [] }),
            {
              conceptId: CONCEPT_ID,
              mode: 'recall',
              format: 'answer',
              prompt: '<img src=x onerror=alert(1)>',
              reference: 'Reference',
            },
            {
              conceptId: CONCEPT_ID,
              mode: 'diagnostic',
              format: 'answer',
              prompt: 'Wrong mode',
              reference: 'Reference',
            },
          ],
        },
      ];
      for (let index = 0; index < cases.length; index += 1) {
        const submitted = await h.service.action(
          generateAction({ operationId: `invalid-${index}`, count: 4 }),
        );
        const jobId = submitted.job!.jobId;
        const taskId = submitted.job ? `task-${h.submitCalls.length}` : '';
        h.succeedTask(taskId, cases[index]);
        const ready = await h.service.action(jobAction('job', jobId));
        expect(ready.job).toMatchObject({ status: 'failed', jobId });
        expect(ready.job?.pins).toBeUndefined();
        expect(ready.job?.notice).toBe('Generated exercises did not pass validation.');
      }
      expect(h.generateCalls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('falls back to parsing plain JSON text and rejects non-JSON output', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction({ count: 1 }));
      const jobId = submitted.job!.jobId;
      h.succeedTaskText('task-1', JSON.stringify({ candidates: [draft()] }));
      const ready = await h.service.action(jobAction('job', jobId));
      expect(ready.job?.status).toBe('ready');

      const second = await h.service.action(generateAction({ operationId: 'op-2', count: 1 }));
      h.succeedTaskText('task-2', 'not json');
      const failed = await h.service.action(jobAction('job', second.job!.jobId));
      expect(failed.job).toMatchObject({
        status: 'failed',
        notice: 'Generated exercises did not pass validation.',
      });
    } finally {
      h.db.close();
    }
  });

  test('binds one-off generation to the session and rejects a non-requested source', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(
        generateAction({ oneOff: true, count: 1, operationId: 'one-off' }),
      );
      expect(submitted.job).toMatchObject({ oneOff: true, status: 'queued' });
      const prompt = texts(h.submitCalls[0]!.request.messages);
      expect(prompt).toContain('"oneOff":true');
      h.succeedTask('task-1', {
        candidates: [draft({ format: 'answer', options: undefined, key: undefined })],
      });
      const ready = await h.service.action(jobAction('job', submitted.job!.jobId));
      expect(ready.job?.status).toBe('ready');
      expect(ready.job?.oneOff).toBe(true);
      expect(h.generateCalls[0]).toMatchObject({
        oneOff: true,
        sessionId: SESSION_ID,
      });
      expect(h.generateCalls[0]?.drafts[0]).not.toHaveProperty('source');
    } finally {
      h.db.close();
    }
  });

  test('maps bank duplicate conflicts to a bounded failed job without pins', async () => {
    const h = await createHarness();
    try {
      h.setBankGenerate(() => {
        throw new GatewayError({
          code: 'conflict',
          message: 'Duplicate exercise prompt.',
          domainCode: 'exercise.duplicate',
        });
      });
      const submitted = await h.service.action(generateAction({ count: 1 }));
      h.succeedTask('task-1', { candidates: [draft()] });
      const failed = await h.service.action(jobAction('job', submitted.job!.jobId));
      expect(failed.job).toMatchObject({
        status: 'failed',
        notice: 'Generated exercises duplicated existing questions.',
      });
      expect(failed.job?.pins).toBeUndefined();
    } finally {
      h.db.close();
    }
  });
});

describe('cancellation, consent and restart recovery', () => {
  test('cancels an active job idempotently and rejects cancelling terminal jobs', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction());
      const jobId = submitted.job!.jobId;
      const cancelled = await h.service.action(jobAction('cancelJob', jobId));
      expect(cancelled.job).toMatchObject({
        jobId,
        status: 'cancelled',
        notice: 'Exercise generation was cancelled.',
      });
      expect(h.tasks.get('task-1')?.status).toBe('cancelled');
      const again = await h.service.action(jobAction('cancelJob', jobId, { operationId: 'op-2' }));
      expect(again.job).toEqual(cancelled.job);
      await expectGatewayError(
        h.service.action(jobAction('cancelJob', jobId, { sessionId: 'other-session' })),
        { code: 'not_found' },
      );
      expect(h.generateCalls).toEqual([]);

      const readyJob = await h.service.action(generateAction({ operationId: 'op-3', count: 1 }));
      h.succeedTask('task-2', { candidates: [draft()] });
      await h.service.action(jobAction('job', readyJob.job!.jobId));
      await expectGatewayError(
        h.service.action(jobAction('cancelJob', readyJob.job!.jobId, { operationId: 'op-4' })),
        { code: 'conflict' },
      );
    } finally {
      h.db.close();
    }
  });

  test('reconciles task failure and out-of-band cancellation without provider calls', async () => {
    const h = await createHarness();
    try {
      const failedJob = await h.service.action(generateAction({ operationId: 'op-fail' }));
      h.failTask('task-1', 'llm_unavailable');
      const failed = await h.service.action(jobAction('job', failedJob.job!.jobId));
      expect(failed.job).toMatchObject({
        status: 'failed',
        notice: 'Exercise generation failed.',
      });

      const cancelledJob = await h.service.action(
        generateAction({ operationId: 'op-cancel', count: 1 }),
      );
      h.cancelTaskDirect('task-2');
      const cancelled = await h.service.action(jobAction('job', cancelledJob.job!.jobId));
      expect(cancelled.job).toMatchObject({
        status: 'cancelled',
        notice: 'Exercise generation was cancelled.',
      });
      expect(h.generateCalls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('rechecks lesson consent and concept version before completing or keeping work active', async () => {
    const h = await createHarness();
    try {
      const first = await h.service.action(generateAction({ operationId: 'op-consent' }));
      h.setConsent('consent-2');
      const lost = await h.service.action(jobAction('job', first.job!.jobId));
      expect(lost.job).toMatchObject({
        status: 'failed',
        notice: 'Exercise generation stopped because lesson consent changed.',
      });
      expect(h.tasks.get('task-1')?.status).toBe('cancelled');
      expect(h.generateCalls).toEqual([]);

      const second = await h.service.action(
        generateAction({ operationId: 'op-concept', count: 1 }),
      );
      h.setVersion('concept-v2');
      h.succeedTask('task-2', { candidates: [draft()] });
      const changed = await h.service.action(jobAction('job', second.job!.jobId));
      expect(changed.job).toMatchObject({
        status: 'failed',
        notice: 'Exercise generation stopped because the concept changed.',
      });
      expect(h.generateCalls).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('initialize fails a job whose task never started at a bounded notice', async () => {
    const h = await createHarness();
    try {
      const submitted = await h.service.action(generateAction());
      h.tasks.clear();
      await h.service.initialize();
      const recovered = await h.service.action(jobAction('job', submitted.job!.jobId));
      expect(recovered.job).toMatchObject({
        status: 'failed',
        notice: 'Exercise generation was interrupted.',
      });
      expect(recovered.job?.pins).toBeUndefined();
    } finally {
      h.db.close();
    }
  });

  test('initialize recovers interrupted jobs and latest returns only the newest safe job per session', async () => {
    const h = await createHarness();
    try {
      const first = await h.service.action(generateAction({ operationId: 'op-a' }));
      const second = await h.service.action(generateAction({ operationId: 'op-b', count: 1 }));
      h.cancelTaskDirect('task-1');
      await h.service.initialize();
      const recovered = await h.service.action(jobAction('job', first.job!.jobId));
      expect(recovered.job?.status).toBe('cancelled');
      expect(h.service.latest(SESSION_ID)?.jobId).toBe(second.job!.jobId);
      expect(h.service.latest('other-session')).toBeUndefined();
      expect(h.service.latest('')).toBeUndefined();
      const latest = h.service.latest(SESSION_ID);
      expect(latest).toMatchObject({ status: 'queued', oneOff: false });
      expect(JSON.stringify(latest)).not.toContain('Which value');
    } finally {
      h.db.close();
    }
  });

  test('close rejects further actions', async () => {
    const h = await createHarness();
    try {
      h.service.close();
      await expectGatewayError(h.service.action(generateAction()), { code: 'llm_cancelled' });
      expect(h.submitCalls).toEqual([]);
    } finally {
      h.db.close();
    }
  });
});
