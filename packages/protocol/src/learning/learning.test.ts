import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, test } from 'vitest';
import type { SyncTransactionIntentOf } from '../sync/transaction.js';
import * as descriptor from './descriptor.js';
import type {
  ApplyProgramIntent,
  AttemptInput,
  AttemptMode,
  AttemptOutcome,
  AttemptRecordedPayload,
  AttemptRecordedEvent,
  ConceptInput,
  ExerciseEvidence,
  LearningAttemptsIntent,
  LearningConceptView,
  LearningGraphIntent,
  LearningJournalRecord,
  LearningProgramIntent,
  LearningPlanItem,
  LearningPlanMeta,
  LearningSyncArgs,
  MasteryState,
  PlanReason,
  ProgramAppliedEvent,
  ProgramAppliedPayload,
  RecordAttemptIntent,
  RemoveConceptIntent,
  SetPrerequisitesIntent,
  UpsertConceptIntent,
} from './descriptor.js';
import * as learning from './index.js';
import * as schemas from './schemas.js';

const now = '2026-12-25T00:00:00.000Z';
const later = '2026-12-26T00:00:00.000Z';

const conceptInput: ConceptInput = {
  id: 'concept-1',
  title: 'Closures',
  description: 'Lexical scope and captured state.',
  topic: 'javascript',
};

const conceptView: LearningConceptView = {
  id: 'concept-1',
  title: 'Closures',
  description: 'Lexical scope and captured state.',
  topic: 'javascript',
  prerequisites: ['basics'],
  mastery: 'reviewing',
  masterySource: 'reviews',
  stage: 2,
  intervalDays: 3,
  dueAt: later,
  needsReexplanation: false,
  attemptCount: 2,
  lastAttemptAt: now,
  lastOutcome: 'correct',
  unlocked: true,
  unmetPrerequisites: [],
};

const planItem: LearningPlanItem = {
  position: 1,
  conceptId: 'concept-1',
  title: 'Closures',
  topic: 'javascript',
  reason: 'review',
  mastery: 'reviewing',
  dueAt: later,
  unmetPrerequisites: [],
};

const planMeta: LearningPlanMeta = {
  generatedAt: now,
  limit: descriptor.LEARNING_PLAN_DEFAULT_LIMIT,
  totalEligible: 1,
  remaining: 0,
};

const attemptInput: AttemptInput = {
  conceptId: 'concept-1',
  mode: 'recall',
  outcome: 'correct',
  sessionId: 'session-1',
  selfExplanation: 'The inner function keeps the outer binding.',
  answeredAt: now,
};

const exerciseEvidence: ExerciseEvidence = {
  questionId: 'question-1',
  questionRevision: 2,
  format: 'multiChoice',
  assistance: 'scaffold',
};

const upsertIntent: UpsertConceptIntent = { kind: 'upsertConcept', concept: conceptInput };
const prerequisitesIntent: SetPrerequisitesIntent = {
  kind: 'setPrerequisites',
  conceptId: 'concept-1',
  prerequisites: ['basics'],
};
const removeIntent: RemoveConceptIntent = { kind: 'removeConcept', conceptId: 'concept-1' };
const recordAttemptIntent: RecordAttemptIntent = { kind: 'recordAttempt', attempt: attemptInput };

const journalRecords: LearningJournalRecord[] = [
  {
    schemaVersion: 1,
    seq: 1,
    type: 'concept.upserted',
    payload: { concept: { ...conceptInput, topic: 'javascript' } },
    recordedAt: now,
  },
  {
    schemaVersion: 1,
    seq: 2,
    type: 'concept.prerequisites_set',
    payload: { conceptId: 'concept-1', prerequisites: ['basics'] },
    recordedAt: now,
  },
  {
    schemaVersion: 1,
    seq: 3,
    type: 'concept.removed',
    payload: { conceptId: 'concept-2' },
    recordedAt: now,
  },
  {
    schemaVersion: 1,
    seq: 4,
    type: 'attempt.recorded',
    payload: {
      attemptId: 'attempt-1',
      conceptId: 'concept-1',
      mode: 'recall',
      outcome: 'correct',
      sessionId: 'session-1',
      selfExplanation: 'Captured binding.',
      answeredAt: now,
    },
    recordedAt: later,
  },
];

describe('learning descriptor constants and types', () => {
  test('publishes event, mastery, attempt and plan constants and bounds', () => {
    expect(descriptor.LEARNING_EVENT_TYPES).toEqual([
      'concept.upserted',
      'concept.prerequisites_set',
      'concept.removed',
      'attempt.recorded',
      'program.applied',
    ]);
    expect(descriptor.MASTERY_STATES).toEqual(['unseen', 'learning', 'reviewing', 'mastered']);
    expect(descriptor.ATTEMPT_MODES).toEqual(['diagnostic', 'recall', 'explain', 'code_reading']);
    expect(descriptor.EXERCISE_FORMATS).toEqual(['answer', 'choice', 'multiChoice', 'ordering']);
    expect(descriptor.EXERCISE_ASSISTANCE_LEVELS).toEqual(['none', 'hint', 'scaffold', 'revealed']);
    expect(descriptor.ATTEMPT_OUTCOMES).toEqual(['correct', 'partial', 'incorrect']);
    expect(descriptor.PLAN_REASONS).toEqual(['relearn', 'review', 'new']);
    expect(descriptor.MASTERY_SOURCES).toEqual(['diagnostic', 'reviews']);
    expect(descriptor.LEARNING_INTERVAL_DAYS).toEqual([0, 1, 3, 7, 21, 60]);
    expect(descriptor.LEARNING_MAX_INTERVAL_DAYS).toBe(60);
    expect(descriptor.LEARNING_MAX_STAGE).toBe(descriptor.LEARNING_INTERVAL_DAYS.length - 1);
    expect(descriptor.LEARNING_MASTERED_STAGE).toBe(4);
    expect(descriptor.LEARNING_DEFAULT_TOPIC).toBe('general');
    expect(descriptor.LEARNING_PLAN_DEFAULT_LIMIT).toBe(20);
    expect(descriptor.LEARNING_PLAN_MAX_LIMIT).toBeGreaterThanOrEqual(
      descriptor.LEARNING_PLAN_DEFAULT_LIMIT,
    );
    expect(descriptor.LEARNING_CONCEPTS_MAX_COUNT).toBe(1024);
    expect(descriptor.LEARNING_PREREQUISITES_MAX_COUNT).toBe(128);
    expect(descriptor.LEARNING_SCHEMA_VERSION).toBe(1);
  });

  test('derived types line up with descriptor unions and journal records', () => {
    expectTypeOf<MasteryState>().toEqualTypeOf<'unseen' | 'learning' | 'reviewing' | 'mastered'>();
    expectTypeOf<AttemptMode>().toEqualTypeOf<
      'diagnostic' | 'recall' | 'explain' | 'code_reading'
    >();
    expectTypeOf<AttemptOutcome>().toEqualTypeOf<'correct' | 'partial' | 'incorrect'>();
    expectTypeOf<ExerciseEvidence>().toEqualTypeOf<{
      questionId: string;
      questionRevision: number;
      format: 'answer' | 'choice' | 'multiChoice' | 'ordering';
      assistance: 'none' | 'hint' | 'scaffold' | 'revealed';
    }>();
    expectTypeOf<AttemptRecordedPayload['exercise']>().toEqualTypeOf<
      ExerciseEvidence | undefined
    >();
    expectTypeOf<PlanReason>().toEqualTypeOf<'relearn' | 'review' | 'new'>();
    expectTypeOf<LearningGraphIntent>().toEqualTypeOf<
      UpsertConceptIntent | SetPrerequisitesIntent | RemoveConceptIntent
    >();
    expectTypeOf<RecordAttemptIntent['attempt']>().toEqualTypeOf<AttemptInput>();
    expectTypeOf<LearningAttemptsIntent>().toEqualTypeOf<RecordAttemptIntent>();
    expectTypeOf<LearningConceptView['masterySource']>().toEqualTypeOf<
      'diagnostic' | 'reviews' | null
    >();
    expectTypeOf<LearningPlanItem['reason']>().toEqualTypeOf<PlanReason>();
    expectTypeOf<AttemptRecordedEvent['payload']>().toEqualTypeOf<AttemptRecordedPayload>();
    expectTypeOf<
      SyncTransactionIntentOf<typeof descriptor.learningGraphTransaction>
    >().toEqualTypeOf<LearningGraphIntent>();
    expectTypeOf<
      SyncTransactionIntentOf<typeof descriptor.learningAttemptsTransaction>
    >().toEqualTypeOf<LearningAttemptsIntent>();
    expectTypeOf<ProgramAppliedEvent['payload']>().toEqualTypeOf<ProgramAppliedPayload>();
    expectTypeOf<ApplyProgramIntent['document']>().toEqualTypeOf<
      LearningProgramIntent['document']
    >();
    expectTypeOf<
      SyncTransactionIntentOf<typeof descriptor.learningProgramTransaction>
    >().toEqualTypeOf<LearningProgramIntent>();
    expectTypeOf<LearningSyncArgs>().toEqualTypeOf<Record<never, never>>();

    const record: LearningJournalRecord = journalRecords[3]!;
    if (record.type === descriptor.ATTEMPT_RECORDED_EVENT_TYPE) {
      expectTypeOf(record.payload.attemptId).toEqualTypeOf<string>();
    }
    expect(record.recordedAt).toBe(later);
  });

  test('sync descriptors expose stable keys, ordering and message types', () => {
    expect(descriptor.learningGraph).toMatchObject({
      kind: 'collection',
      prefix: 'learning.graph',
      requestType: 'learning.graph.sync.request',
      responseType: 'learning.graph.sync.response',
      updateType: 'learning.graph.update',
    });
    expect(descriptor.learningGraph.key({})).toBe('main');
    expect(descriptor.learningGraph.itemId(conceptView)).toBe('concept-1');
    expect(
      descriptor.learningGraph.compare?.(
        { ...conceptView, id: 'concept-b' },
        { ...conceptView, id: 'concept-a' },
      ),
    ).toBe(1);
    expect(descriptor.learningGraph.compare?.(conceptView, conceptView)).toBe(0);

    expect(descriptor.learningPlan).toMatchObject({
      kind: 'collection',
      prefix: 'learning.plan',
      requestType: 'learning.plan.sync.request',
      responseType: 'learning.plan.sync.response',
      updateType: 'learning.plan.update',
    });
    expect(descriptor.learningPlan.key({})).toBe('main');
    expect(descriptor.learningPlan.itemId(planItem)).toBe('concept-1');
    expect(
      descriptor.learningPlan.compare?.({ ...planItem, position: 2 }, { ...planItem, position: 1 }),
    ).toBe(1);
    expect(
      descriptor.learningPlan.compare?.(
        { ...planItem, conceptId: 'concept-b' },
        { ...planItem, conceptId: 'concept-a' },
      ),
    ).toBe(1);

    expect(descriptor.learningGraphTransaction).toMatchObject({
      prefix: 'learning.graph',
      requestType: 'learning.graph.transaction.request',
      responseType: 'learning.graph.transaction.response',
    });
    expect(descriptor.learningGraphTransaction.key({})).toBe('main');
    expect(descriptor.learningAttemptsTransaction).toMatchObject({
      prefix: 'learning.attempts',
      requestType: 'learning.attempts.transaction.request',
      responseType: 'learning.attempts.transaction.response',
    });
    expect(descriptor.learningAttemptsTransaction.key({})).toBe('main');
    expect(descriptor.learningProgramTransaction).toMatchObject({
      prefix: 'learning.program',
      requestType: 'learning.program.transaction.request',
      responseType: 'learning.program.transaction.response',
    });
    expect(descriptor.learningProgramTransaction.key({})).toBe('main');

    expect(descriptor.learningSyncResources.resources.graph).toBe(descriptor.learningGraph);
    expect(descriptor.learningSyncResources.resources.plan).toBe(descriptor.learningPlan);
    expect(descriptor.learningSyncResources.transactions.graph).toBe(
      descriptor.learningGraphTransaction,
    );
    expect(descriptor.learningSyncResources.transactions.attempts).toBe(
      descriptor.learningAttemptsTransaction,
    );
    expect(descriptor.learningSyncResources.transactions.program).toBe(
      descriptor.learningProgramTransaction,
    );
  });

  test('descriptor.ts is zero-Zod and has no runtime imports', () => {
    const source = readFileSync(new URL('./descriptor.ts', import.meta.url), 'utf8');
    const runtimeImports = source
      .split('\n')
      .filter((line) => /^\s*import\b/.test(line) && !/^\s*import\s+type\b/.test(line));
    expect(runtimeImports).toEqual([]);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/from ['"]zod['"]/);
  });

  test('index re-exports descriptor and schemas and package exposes learning subpaths', () => {
    expect(learning.learningGraph).toBe(descriptor.learningGraph);
    expect(learning.learningSyncResources).toBe(descriptor.learningSyncResources);
    expect(learning.LearningConceptViewSchema).toBe(schemas.LearningConceptViewSchema);
    expect(learning.LearningGraphSchemas).toBe(schemas.LearningGraphSchemas);

    const packageJson = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports?: Record<string, unknown> };
    expect(packageJson.exports).toMatchObject({
      './learning': {
        types: './dist/learning/index.d.ts',
        import: './dist/learning/index.js',
      },
      './learning/descriptor': {
        types: './dist/learning/descriptor.d.ts',
        import: './dist/learning/descriptor.js',
      },
      './learning/schemas': {
        types: './dist/learning/schemas.d.ts',
        import: './dist/learning/schemas.js',
      },
    });
  });
});

describe('learning structural schemas', () => {
  test('views, metas, intents and journal records round-trip', () => {
    expect(schemas.ConceptInputSchema.parse(conceptInput)).toEqual(conceptInput);
    expect(schemas.LearningConceptViewSchema.parse(conceptView)).toEqual(conceptView);
    expect(schemas.LearningGraphMetaSchema.parse({ total: 1 })).toEqual({ total: 1 });
    expect(schemas.LearningPlanItemSchema.parse(planItem)).toEqual(planItem);
    expect(schemas.LearningPlanMetaSchema.parse(planMeta)).toEqual(planMeta);
    expect(schemas.AttemptInputSchema.parse(attemptInput)).toEqual(attemptInput);

    expect(schemas.UpsertConceptIntentSchema.parse(upsertIntent)).toEqual(upsertIntent);
    expect(schemas.SetPrerequisitesIntentSchema.parse(prerequisitesIntent)).toEqual(
      prerequisitesIntent,
    );
    expect(schemas.RemoveConceptIntentSchema.parse(removeIntent)).toEqual(removeIntent);
    expect(schemas.LearningGraphIntentSchema.parse(upsertIntent)).toEqual(upsertIntent);
    expect(schemas.RecordAttemptIntentSchema.parse(recordAttemptIntent)).toEqual(
      recordAttemptIntent,
    );
    expect(schemas.LearningAttemptsIntentSchema.parse(recordAttemptIntent)).toEqual(
      recordAttemptIntent,
    );

    for (const record of journalRecords) {
      expect(schemas.LearningJournalRecordSchema.parse(record)).toEqual(record);
    }
    const event = {
      type: 'attempt.recorded',
      payload: journalRecords[3]!.payload,
    };
    expect(schemas.LearningJournalEventSchema.parse(event)).toEqual(event);
  });

  test('exercise evidence is bounded and never enters plain attempt intents', () => {
    expect(schemas.ExerciseEvidenceSchema.parse(exerciseEvidence)).toEqual(exerciseEvidence);
    for (const format of descriptor.EXERCISE_FORMATS) {
      expect(
        schemas.ExerciseEvidenceSchema.safeParse({ ...exerciseEvidence, format }).success,
      ).toBe(true);
    }
    for (const assistance of descriptor.EXERCISE_ASSISTANCE_LEVELS) {
      expect(
        schemas.ExerciseEvidenceSchema.safeParse({ ...exerciseEvidence, assistance }).success,
      ).toBe(true);
    }
    const recorded = {
      schemaVersion: 1,
      seq: 5,
      recordedAt: now,
      type: descriptor.ATTEMPT_RECORDED_EVENT_TYPE,
      payload: {
        attemptId: 'attempt-exercise',
        conceptId: 'concept-1',
        mode: 'recall',
        outcome: 'correct',
        stepId: 'step-1',
        stepRevision: 2,
        conceptVersion: 'v1:2',
        exercise: exerciseEvidence,
      },
    };
    expect(schemas.LearningJournalRecordSchema.parse(recorded)).toEqual(recorded);
    expect(
      schemas.AttemptRecordedPayloadSchema.safeParse({
        ...recorded.payload,
        exercise: { ...exerciseEvidence, questionId: '' },
      }).success,
    ).toBe(false);
    for (const patch of [
      { questionId: '   ' },
      { questionId: 'bad\nid' },
      { questionId: 'x'.repeat(descriptor.LEARNING_QUESTION_ID_MAX_LENGTH + 1) },
      { questionRevision: 0 },
      { questionRevision: -1 },
      { questionRevision: 1.5 },
      { questionRevision: Number.MAX_SAFE_INTEGER + 1 },
      { format: 'essay' },
      { assistance: 'worked' },
    ]) {
      expect(
        schemas.ExerciseEvidenceSchema.safeParse({ ...exerciseEvidence, ...patch }).success,
      ).toBe(false);
    }
    expect(schemas.AttemptRecordedPayloadSchema.safeParse(recorded.payload).success).toBe(true);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({
        ...recorded,
        payload: { ...recorded.payload, exercise: { questionId: 'q' } },
      }).success,
    ).toBe(false);

    // Plain sync attempts ignore unknown keys, so forged evidence cannot become attempt data.
    const parsedIntent = schemas.RecordAttemptIntentSchema.parse({
      kind: 'recordAttempt',
      attempt: { ...attemptInput, exercise: exerciseEvidence },
    });
    expect(parsedIntent).toEqual(recordAttemptIntent);
    expect(parsedIntent.attempt).not.toHaveProperty('exercise');
  });

  test('sync requests, responses, updates and transaction wires round-trip', () => {
    const graphRequest = {
      type: 'learning.graph.sync.request',
      requestId: 'req-1',
      args: {},
      subscribe: {},
      sync: { epoch: 'epoch-1', afterSyncId: 0 },
    };
    expect(schemas.LearningGraphSyncRequestSchema.parse(graphRequest)).toEqual(graphRequest);
    expect(
      schemas.LearningPlanSyncRequestSchema.parse({
        ...graphRequest,
        type: 'learning.plan.sync.request',
      }),
    ).toMatchObject({ args: {} });

    const graphResponse = {
      type: 'learning.graph.sync.response',
      payload: {
        requestId: 'req-1',
        sync: { mode: 'snapshot', epoch: 'epoch-1', headSyncId: 1, reason: 'no_cursor' },
        snapshot: { items: [{ syncId: 1, value: conceptView }], meta: { total: 1 } },
        error: null,
      },
    };
    expect(schemas.LearningGraphSyncResponseSchema.parse(graphResponse)).toEqual(graphResponse);

    const planResponse = {
      type: 'learning.plan.sync.response',
      payload: {
        requestId: 'req-2',
        sync: { mode: 'snapshot', epoch: 'epoch-1', headSyncId: 2 },
        snapshot: { items: [{ syncId: 2, value: planItem }], meta: planMeta },
        error: null,
      },
    };
    expect(schemas.LearningPlanSyncResponseSchema.parse(planResponse)).toEqual(planResponse);

    const graphUpdate = {
      type: 'learning.graph.update',
      payload: {
        epoch: 'epoch-1',
        prevSyncId: 1,
        syncId: 2,
        event: {
          upserts: [{ syncId: 2, value: conceptView }],
          removals: [{ id: 'concept-2', syncId: 2 }],
          meta: { total: 1 },
        },
      },
    };
    expect(schemas.LearningGraphUpdateSchema.parse(graphUpdate)).toEqual(graphUpdate);
    expect(schemas.LearningGraphDeltaSchema.parse(graphUpdate.payload.event)).toEqual(
      graphUpdate.payload.event,
    );

    const planUpdate = {
      type: 'learning.plan.update',
      payload: {
        epoch: 'epoch-1',
        prevSyncId: 2,
        syncId: 3,
        event: { upserts: [], removals: [], meta: planMeta },
      },
    };
    expect(schemas.LearningPlanUpdateSchema.parse(planUpdate)).toEqual(planUpdate);
    expect(schemas.LearningPlanSnapshotSchema.parse(planResponse.payload.snapshot)).toEqual(
      planResponse.payload.snapshot,
    );

    const graphTransactionRequest = {
      type: 'learning.graph.transaction.request',
      requestId: 'req-3',
      clientId: 'client-a',
      transactionId: 1,
      args: {},
      intent: prerequisitesIntent,
    };
    expect(schemas.LearningGraphTransactionRequestSchema.parse(graphTransactionRequest)).toEqual(
      graphTransactionRequest,
    );

    const attemptsTransactionRequest = {
      type: 'learning.attempts.transaction.request',
      requestId: 'req-4',
      clientId: 'client-a',
      transactionId: 2,
      baseSyncId: 3,
      args: {},
      intent: recordAttemptIntent,
    };
    expect(
      schemas.LearningAttemptsTransactionRequestSchema.parse(attemptsTransactionRequest),
    ).toEqual(attemptsTransactionRequest);

    const accepted = {
      type: 'learning.graph.transaction.response',
      payload: {
        requestId: 'req-3',
        transactionId: 1,
        status: 'accepted',
        syncId: 4,
        error: null,
      },
    };
    expect(schemas.LearningGraphTransactionResponseSchema.parse(accepted)).toEqual(accepted);

    const rejected = {
      type: 'learning.attempts.transaction.response',
      payload: {
        requestId: 'req-4',
        transactionId: 2,
        status: 'rejected',
        syncId: null,
        error: {
          code: 'not_found',
          message: 'Concept does not exist',
          retryable: false,
          domainCode: 'learning.concept_missing',
        },
      },
    };
    expect(schemas.LearningAttemptsTransactionResponseSchema.parse(rejected)).toEqual(rejected);
  });

  test('program.applied events and learning.program transactions round-trip and validate', () => {
    const document = {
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
          topic: 'general',
          prerequisites: ['javascript-scope'],
        },
      ],
    };
    const applyIntent = { kind: 'applyProgram', document };
    expect(schemas.LearningProgramIntentSchema.parse(applyIntent)).toEqual(applyIntent);

    const programEvent = {
      type: 'program.applied',
      payload: {
        program: 'frontend-interview',
        digest: 'a'.repeat(64),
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
            topic: 'general',
            prerequisites: ['javascript-scope'],
          },
        ],
      },
    };
    expect(schemas.ProgramAppliedPayloadSchema.parse(programEvent.payload)).toEqual(
      programEvent.payload,
    );
    expect(schemas.LearningJournalEventSchema.parse(programEvent)).toEqual(programEvent);
    expect(
      schemas.LearningJournalRecordSchema.parse({
        schemaVersion: 1,
        seq: 1,
        recordedAt: now,
        ...programEvent,
      }),
    ).toMatchObject(programEvent);

    const request = {
      type: 'learning.program.transaction.request',
      requestId: 'req-program',
      clientId: 'client-a',
      transactionId: 7,
      args: {},
      intent: applyIntent,
    };
    expect(schemas.LearningProgramTransactionRequestSchema.parse(request)).toEqual(request);
    const accepted = {
      type: 'learning.program.transaction.response',
      payload: {
        requestId: 'req-program',
        transactionId: 7,
        status: 'accepted',
        syncId: 8,
        error: null,
      },
    };
    expect(schemas.LearningProgramTransactionResponseSchema.parse(accepted)).toEqual(accepted);

    expect(
      schemas.LearningJournalEventSchema.safeParse({
        ...programEvent,
        payload: { ...programEvent.payload, digest: 'not-a-digest' },
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalEventSchema.safeParse({
        ...programEvent,
        payload: { ...programEvent.payload, program: 'Invalid Program' },
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalEventSchema.safeParse({
        ...programEvent,
        payload: { ...programEvent.payload, concepts: [{ id: 'a' }] },
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningProgramIntentSchema.safeParse({ kind: 'deleteProgram', document }).success,
    ).toBe(false);
    expect(
      schemas.LearningProgramIntentSchema.safeParse({
        kind: 'applyProgram',
        document: { ...document, schemaVersion: 2 },
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningProgramIntentSchema.safeParse({
        kind: 'applyProgram',
        document: { ...document, concepts: [{ id: 'a', title: '' }] },
      }).success,
    ).toBe(false);

    const evidenceDocument = {
      ...document,
      concepts: [{ ...document.concepts[0], attempts: [] }],
    };
    const preserved = schemas.ProgramDocumentInputSchema.parse(evidenceDocument);
    expect(preserved.concepts[0]).toHaveProperty('attempts');
  });

  test('unknown keys are stripped while unknown variants and malformed fields are rejected', () => {
    expect(
      schemas.LearningGraphIntentSchema.parse({
        ...upsertIntent,
        extra: 'ignored',
        concept: { ...conceptInput, extra: 'ignored' },
      }),
    ).toEqual(upsertIntent);
    expect(
      schemas.LearningGraphSyncRequestSchema.parse({
        ...{ type: 'learning.graph.sync.request', requestId: 'req-1', args: {} },
        args: { extra: 'ignored' },
        extra: 'ignored',
      }),
    ).toEqual({ type: 'learning.graph.sync.request', requestId: 'req-1', args: {} });
    expect(schemas.LearningConceptViewSchema.parse({ ...conceptView, extra: 'ignored' })).toEqual(
      conceptView,
    );
    expect(
      schemas.LearningJournalRecordSchema.parse({
        ...journalRecords[3]!,
        extra: 'ignored',
        payload: { ...journalRecords[3]!.payload, extra: 'ignored' },
      }),
    ).toEqual(journalRecords[3]);

    expect(
      schemas.LearningGraphIntentSchema.safeParse({ kind: 'deleteConcept', conceptId: 'c' })
        .success,
    ).toBe(false);
    expect(
      schemas.LearningAttemptsIntentSchema.safeParse({
        kind: 'gradeAttempt',
        attempt: attemptInput,
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningGraphIntentSchema.safeParse({ kind: 'upsertConcept', concept: { id: 'c' } })
        .success,
    ).toBe(false);
    expect(schemas.AttemptInputSchema.safeParse({ ...attemptInput, mode: 'quiz' }).success).toBe(
      false,
    );
    expect(
      schemas.AttemptInputSchema.safeParse({ ...attemptInput, outcome: 'almost' }).success,
    ).toBe(false);
    expect(
      schemas.LearningConceptViewSchema.safeParse({ ...conceptView, mastery: 'known' }).success,
    ).toBe(false);
    expect(
      schemas.LearningPlanItemSchema.safeParse({ ...planItem, reason: 'urgent' }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({
        ...journalRecords[0]!,
        type: 'concept.moved',
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({ ...journalRecords[0]!, schemaVersion: 2 })
        .success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({ ...journalRecords[3]!, payload: {} }).success,
    ).toBe(false);
  });

  test('bounds reject oversized, blank, duplicate and out-of-range values', () => {
    for (const id of [
      '',
      '   ',
      'bad\nid',
      'x'.repeat(descriptor.LEARNING_CONCEPT_ID_MAX_LENGTH + 1),
    ]) {
      expect(schemas.ConceptIdSchema.safeParse(id).success).toBe(false);
    }
    expect(
      schemas.ConceptIdSchema.safeParse('x'.repeat(descriptor.LEARNING_CONCEPT_ID_MAX_LENGTH))
        .success,
    ).toBe(true);
    expect(schemas.ConceptInputSchema.safeParse({ ...conceptInput, title: '   ' }).success).toBe(
      false,
    );
    expect(
      schemas.ConceptInputSchema.safeParse({
        ...conceptInput,
        title: 'x'.repeat(descriptor.LEARNING_CONCEPT_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.ConceptInputSchema.safeParse({
        ...conceptInput,
        description: 'x'.repeat(descriptor.LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.ConceptInputSchema.safeParse({
        ...conceptInput,
        topic: 'x'.repeat(descriptor.LEARNING_CONCEPT_TOPIC_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    for (const prerequisites of [
      ['concept-1', 'concept-1'],
      Array.from(
        { length: descriptor.LEARNING_PREREQUISITES_MAX_COUNT + 1 },
        (_, index) => `concept-${index}`,
      ),
    ]) {
      expect(
        schemas.SetPrerequisitesIntentSchema.safeParse({
          kind: 'setPrerequisites',
          conceptId: 'concept-1',
          prerequisites,
        }).success,
      ).toBe(false);
    }

    expect(
      schemas.AttemptInputSchema.safeParse({
        ...attemptInput,
        sessionId: 'x'.repeat(descriptor.LEARNING_SESSION_ID_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.AttemptInputSchema.safeParse({
        ...attemptInput,
        selfExplanation: 'x'.repeat(descriptor.LEARNING_SELF_EXPLANATION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      schemas.AttemptInputSchema.safeParse({
        ...attemptInput,
        answeredAt: 'x'.repeat(descriptor.LEARNING_TIMESTAMP_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(schemas.AttemptInputSchema.safeParse({ ...attemptInput, answeredAt: '' }).success).toBe(
      false,
    );

    for (const patch of [
      { stage: -1 },
      { stage: descriptor.LEARNING_MAX_STAGE + 1 },
      { stage: 1.5 },
      { intervalDays: -1 },
      { intervalDays: descriptor.LEARNING_MAX_INTERVAL_DAYS + 1 },
      { attemptCount: -1 },
      { masterySource: 'guess' },
    ]) {
      expect(
        schemas.LearningConceptViewSchema.safeParse({ ...conceptView, ...patch }).success,
      ).toBe(false);
    }

    for (const patch of [
      { position: 0 },
      { position: descriptor.LEARNING_PLAN_MAX_LIMIT + 1 },
      { reason: 'unknown' },
    ]) {
      expect(schemas.LearningPlanItemSchema.safeParse({ ...planItem, ...patch }).success).toBe(
        false,
      );
    }
    for (const patch of [
      { limit: 0 },
      { limit: descriptor.LEARNING_PLAN_MAX_LIMIT + 1 },
      { totalEligible: -1 },
      { remaining: planMeta.totalEligible + 1 },
    ]) {
      expect(schemas.LearningPlanMetaSchema.safeParse({ ...planMeta, ...patch }).success).toBe(
        false,
      );
    }
    expect(
      schemas.LearningGraphMetaSchema.safeParse({
        total: descriptor.LEARNING_CONCEPTS_MAX_COUNT + 1,
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({ ...journalRecords[0]!, seq: 0 }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({ ...journalRecords[0]!, recordedAt: '' })
        .success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({
        ...journalRecords[0]!,
        recordedAt: 'not-a-timestamp',
      }).success,
    ).toBe(false);
    expect(
      schemas.LearningJournalRecordSchema.safeParse({
        ...journalRecords[0]!,
        seq: Number.MAX_SAFE_INTEGER + 1,
      }).success,
    ).toBe(false);
  });
});
