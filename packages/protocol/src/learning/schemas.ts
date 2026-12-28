import { z } from 'zod';
import {
  PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
  PROGRAM_CONCEPT_ID_MAX_LENGTH,
  PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
  PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
  PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_SCHEMA_VERSION,
} from '@ophinion/program';
import {
  ATTEMPT_MODES,
  ATTEMPT_OUTCOMES,
  ATTEMPT_RECORDED_EVENT_TYPE,
  CONCEPT_PREREQUISITES_SET_EVENT_TYPE,
  CONCEPT_REMOVED_EVENT_TYPE,
  CONCEPT_UPSERTED_EVENT_TYPE,
  EXERCISE_ASSISTANCE_LEVELS,
  EXERCISE_FORMATS,
  LEARNING_ATTEMPT_ID_MAX_LENGTH,
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_CONCEPT_ID_MAX_LENGTH,
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_CONCEPT_TOPIC_MAX_LENGTH,
  LEARNING_CONCEPT_VERSION_MAX_LENGTH,
  LEARNING_CONCEPTS_MAX_COUNT,
  LEARNING_MAX_INTERVAL_DAYS,
  LEARNING_MAX_STAGE,
  LEARNING_PLAN_MAX_LIMIT,
  LEARNING_PREREQUISITES_MAX_COUNT,
  LEARNING_QUESTION_ID_MAX_LENGTH,
  LEARNING_SCHEMA_VERSION,
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
  LEARNING_SESSION_ID_MAX_LENGTH,
  LEARNING_STUDY_STEP_ID_MAX_LENGTH,
  LEARNING_TIMESTAMP_MAX_LENGTH,
  MASTERY_SOURCES,
  MASTERY_STATES,
  PLAN_REASONS,
  PROGRAM_APPLIED_EVENT_TYPE,
  learningAttemptsTransaction,
  learningGraph,
  learningGraphTransaction,
  learningPlan,
  learningProgramTransaction,
} from './descriptor.js';
import {
  VersionedRemovalSchema,
  defineSyncCollectionSchemas,
  defineSyncTransactionSchemas,
  versionedItemSchema,
} from '../sync/schemas.js';

// Wire schemas stay structural (no transform/catch/preprocess/strict) and ignore unknown object
// keys for forward compatibility. Required fields and discriminators are never guessed.

const nonBlank = (value: string): boolean => value.trim().length > 0;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const identifier = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => nonBlank(value) && !hasControlCharacter(value), {
      message: 'identifier must be nonblank and contain no control characters',
    });

const timestamp = () =>
  z
    .string()
    .min(1)
    .max(LEARNING_TIMESTAMP_MAX_LENGTH)
    .refine((value) => nonBlank(value) && Number.isFinite(Date.parse(value)), {
      message: 'timestamp must be a valid ISO date-time string',
    });

export const LearningTimestampSchema = timestamp();
export const ConceptIdSchema = identifier(LEARNING_CONCEPT_ID_MAX_LENGTH);
export const AttemptIdSchema = identifier(LEARNING_ATTEMPT_ID_MAX_LENGTH);
export const SessionIdSchema = identifier(LEARNING_SESSION_ID_MAX_LENGTH);
export const StudyStepIdSchema = identifier(LEARNING_STUDY_STEP_ID_MAX_LENGTH);
export const ConceptVersionSchema = identifier(LEARNING_CONCEPT_VERSION_MAX_LENGTH);
export const StudyStepRevisionSchema = z
  .number()
  .int()
  .min(0)
  .refine(Number.isSafeInteger, { message: 'revision must be a safe integer' });
export const PrerequisiteListSchema = z
  .array(ConceptIdSchema)
  .max(LEARNING_PREREQUISITES_MAX_COUNT)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'concept identifiers must be unique',
  });

export const ConceptTitleSchema = z
  .string()
  .min(1)
  .max(LEARNING_CONCEPT_TITLE_MAX_LENGTH)
  .refine(nonBlank, { message: 'title must not be blank' });
export const ConceptDescriptionSchema = z.string().max(LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH);
export const ConceptTopicSchema = z
  .string()
  .min(1)
  .max(LEARNING_CONCEPT_TOPIC_MAX_LENGTH)
  .refine(nonBlank, { message: 'topic must not be blank' });

export const MasteryStateSchema = z.enum(MASTERY_STATES);
export const MasterySourceSchema = z.enum(MASTERY_SOURCES);
export const AttemptModeSchema = z.enum(ATTEMPT_MODES);
export const AttemptOutcomeSchema = z.enum(ATTEMPT_OUTCOMES);
export const PlanReasonSchema = z.enum(PLAN_REASONS);
export const AttemptOutcomeOrNullSchema = AttemptOutcomeSchema.nullable();
export const ExerciseQuestionIdSchema = identifier(LEARNING_QUESTION_ID_MAX_LENGTH);
export const ExerciseQuestionRevisionSchema = z
  .number()
  .int()
  .min(1)
  .refine(Number.isSafeInteger, { message: 'questionRevision must be a safe integer' });
export const ExerciseFormatSchema = z.enum(EXERCISE_FORMATS);
export const ExerciseAssistanceSchema = z.enum(EXERCISE_ASSISTANCE_LEVELS);
export const ExerciseEvidenceSchema = z.object({
  questionId: ExerciseQuestionIdSchema,
  questionRevision: ExerciseQuestionRevisionSchema,
  format: ExerciseFormatSchema,
  assistance: ExerciseAssistanceSchema,
});

export const ConceptInputSchema = z.object({
  id: ConceptIdSchema,
  title: ConceptTitleSchema,
  description: ConceptDescriptionSchema.optional(),
  topic: ConceptTopicSchema.optional(),
});

export const LearningConceptSchema = z.object({
  id: ConceptIdSchema,
  title: ConceptTitleSchema,
  description: ConceptDescriptionSchema.optional(),
  topic: ConceptTopicSchema,
});

export const AttemptInputSchema = z.object({
  conceptId: ConceptIdSchema,
  mode: AttemptModeSchema,
  outcome: AttemptOutcomeSchema,
  sessionId: SessionIdSchema.optional(),
  selfExplanation: z.string().max(LEARNING_SELF_EXPLANATION_MAX_LENGTH).optional(),
  answeredAt: LearningTimestampSchema.optional(),
});

export const LearningConceptViewSchema = z.object({
  id: ConceptIdSchema,
  title: ConceptTitleSchema,
  description: ConceptDescriptionSchema.optional(),
  topic: ConceptTopicSchema,
  prerequisites: PrerequisiteListSchema,
  mastery: MasteryStateSchema,
  masterySource: MasterySourceSchema.nullable(),
  stage: z.number().int().min(0).max(LEARNING_MAX_STAGE),
  intervalDays: z.number().int().min(0).max(LEARNING_MAX_INTERVAL_DAYS),
  dueAt: LearningTimestampSchema.nullable(),
  needsReexplanation: z.boolean(),
  attemptCount: z.number().int().nonnegative(),
  lastAttemptAt: LearningTimestampSchema.nullable(),
  lastOutcome: AttemptOutcomeOrNullSchema,
  unlocked: z.boolean(),
  unmetPrerequisites: PrerequisiteListSchema,
});

export const LearningGraphMetaSchema = z.object({
  total: z.number().int().nonnegative().max(LEARNING_CONCEPTS_MAX_COUNT),
});

export const LearningPlanItemSchema = z.object({
  position: z.number().int().min(1).max(LEARNING_PLAN_MAX_LIMIT),
  conceptId: ConceptIdSchema,
  title: ConceptTitleSchema,
  topic: ConceptTopicSchema,
  reason: PlanReasonSchema,
  mastery: MasteryStateSchema,
  dueAt: LearningTimestampSchema.nullable(),
  unmetPrerequisites: PrerequisiteListSchema,
});

export const LearningPlanMetaSchema = z
  .object({
    generatedAt: LearningTimestampSchema,
    limit: z.number().int().min(1).max(LEARNING_PLAN_MAX_LIMIT),
    totalEligible: z.number().int().nonnegative().max(LEARNING_CONCEPTS_MAX_COUNT),
    remaining: z.number().int().nonnegative().max(LEARNING_CONCEPTS_MAX_COUNT),
  })
  .refine((meta) => meta.remaining <= meta.totalEligible, {
    message: 'remaining must not exceed totalEligible',
  });

export const UpsertConceptIntentSchema = z.object({
  kind: z.literal('upsertConcept'),
  concept: ConceptInputSchema,
});

export const SetPrerequisitesIntentSchema = z.object({
  kind: z.literal('setPrerequisites'),
  conceptId: ConceptIdSchema,
  prerequisites: PrerequisiteListSchema,
});

export const RemoveConceptIntentSchema = z.object({
  kind: z.literal('removeConcept'),
  conceptId: ConceptIdSchema,
});

export const LearningGraphIntentSchema = z.discriminatedUnion('kind', [
  UpsertConceptIntentSchema,
  SetPrerequisitesIntentSchema,
  RemoveConceptIntentSchema,
]);

export const RecordAttemptIntentSchema = z.object({
  kind: z.literal('recordAttempt'),
  attempt: AttemptInputSchema,
});

export const LearningAttemptsIntentSchema = z.discriminatedUnion('kind', [
  RecordAttemptIntentSchema,
]);

const ProgramIdSchema = z
  .string()
  .min(1)
  .max(PROGRAM_ID_MAX_LENGTH)
  .regex(PROGRAM_ID_PATTERN, { message: 'program must match ^[a-z][a-z0-9-]{0,63}$' });

// Program documents are intentionally strict about fields: unknown and evidence-shaped fields are
// preserved here so `validateProgramDocument` can reject them with a stable diagnostic instead of
// the wire schema silently stripping them.
export const ProgramDocumentConceptSchema = z.looseObject({
  id: identifier(PROGRAM_CONCEPT_ID_MAX_LENGTH),
  title: z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'title must not be blank' }),
  description: z.string().max(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH).optional(),
  topic: z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH)
    .refine(nonBlank, { message: 'topic must not be blank' })
    .optional(),
  prerequisites: z
    .array(identifier(PROGRAM_CONCEPT_ID_MAX_LENGTH))
    .max(PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'concept identifiers must be unique',
    })
    .optional(),
});

export const ProgramDocumentInputSchema = z.looseObject({
  schemaVersion: z.literal(PROGRAM_SCHEMA_VERSION),
  program: ProgramIdSchema,
  concepts: z.array(ProgramDocumentConceptSchema).max(PROGRAM_CONCEPTS_MAX_COUNT),
});

export const ApplyProgramIntentSchema = z.object({
  kind: z.literal('applyProgram'),
  document: ProgramDocumentInputSchema,
});

export const LearningProgramIntentSchema = z.discriminatedUnion('kind', [ApplyProgramIntentSchema]);

export const ConceptUpsertedPayloadSchema = z.object({
  concept: LearningConceptSchema,
});

export const ConceptPrerequisitesSetPayloadSchema = z.object({
  conceptId: ConceptIdSchema,
  prerequisites: PrerequisiteListSchema,
});

export const ConceptRemovedPayloadSchema = z.object({
  conceptId: ConceptIdSchema,
});

export const AttemptRecordedPayloadSchema = z
  .object({
    attemptId: AttemptIdSchema,
    conceptId: ConceptIdSchema,
    mode: AttemptModeSchema,
    outcome: AttemptOutcomeSchema,
    sessionId: SessionIdSchema.optional(),
    selfExplanation: z.string().max(LEARNING_SELF_EXPLANATION_MAX_LENGTH).optional(),
    answeredAt: LearningTimestampSchema.optional(),
    stepId: StudyStepIdSchema.optional(),
    stepRevision: StudyStepRevisionSchema.optional(),
    conceptVersion: ConceptVersionSchema.optional(),
    exercise: ExerciseEvidenceSchema.optional(),
  })
  .refine(
    (payload) => {
      const present = [
        payload.stepId !== undefined,
        payload.stepRevision !== undefined,
        payload.conceptVersion !== undefined,
      ];
      return present.every(Boolean) || present.every((value) => !value);
    },
    {
      message: 'stepId, stepRevision and conceptVersion must appear together',
      path: ['stepId'],
    },
  );

export const ProgramDigestSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, { message: 'digest must be a 64-character lowercase hex digest' });

export const ProgramConceptSchema = z.object({
  id: identifier(PROGRAM_CONCEPT_ID_MAX_LENGTH),
  title: z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'title must not be blank' }),
  description: z.string().max(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH).optional(),
  topic: z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH)
    .refine(nonBlank, { message: 'topic must not be blank' }),
  prerequisites: z
    .array(identifier(PROGRAM_CONCEPT_ID_MAX_LENGTH))
    .max(PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'concept identifiers must be unique',
    }),
});

export const ProgramAppliedPayloadSchema = z.object({
  program: ProgramIdSchema,
  digest: ProgramDigestSchema,
  concepts: z
    .array(ProgramConceptSchema)
    .max(PROGRAM_CONCEPTS_MAX_COUNT)
    .refine((concepts) => new Set(concepts.map((concept) => concept.id)).size === concepts.length, {
      message: 'concept identifiers must be unique',
    }),
});

export const LearningJournalEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(CONCEPT_UPSERTED_EVENT_TYPE),
    payload: ConceptUpsertedPayloadSchema,
  }),
  z.object({
    type: z.literal(CONCEPT_PREREQUISITES_SET_EVENT_TYPE),
    payload: ConceptPrerequisitesSetPayloadSchema,
  }),
  z.object({
    type: z.literal(CONCEPT_REMOVED_EVENT_TYPE),
    payload: ConceptRemovedPayloadSchema,
  }),
  z.object({
    type: z.literal(ATTEMPT_RECORDED_EVENT_TYPE),
    payload: AttemptRecordedPayloadSchema,
  }),
  z.object({
    type: z.literal(PROGRAM_APPLIED_EVENT_TYPE),
    payload: ProgramAppliedPayloadSchema,
  }),
]);

const journalRecordBase = {
  schemaVersion: z.literal(LEARNING_SCHEMA_VERSION),
  seq: z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, { message: 'seq must be a positive safe integer' }),
  recordedAt: LearningTimestampSchema,
};

export const LearningJournalRecordSchema = z.discriminatedUnion('type', [
  z.object({
    ...journalRecordBase,
    type: z.literal(CONCEPT_UPSERTED_EVENT_TYPE),
    payload: ConceptUpsertedPayloadSchema,
  }),
  z.object({
    ...journalRecordBase,
    type: z.literal(CONCEPT_PREREQUISITES_SET_EVENT_TYPE),
    payload: ConceptPrerequisitesSetPayloadSchema,
  }),
  z.object({
    ...journalRecordBase,
    type: z.literal(CONCEPT_REMOVED_EVENT_TYPE),
    payload: ConceptRemovedPayloadSchema,
  }),
  z.object({
    ...journalRecordBase,
    type: z.literal(ATTEMPT_RECORDED_EVENT_TYPE),
    payload: AttemptRecordedPayloadSchema,
  }),
  z.object({
    ...journalRecordBase,
    type: z.literal(PROGRAM_APPLIED_EVENT_TYPE),
    payload: ProgramAppliedPayloadSchema,
  }),
]);

export const LearningSyncArgsSchema = z.object({});

export const LearningGraphSchemas = defineSyncCollectionSchemas({
  resource: learningGraph,
  args: LearningSyncArgsSchema,
  item: LearningConceptViewSchema,
  meta: LearningGraphMetaSchema,
});

export const LearningPlanSchemas = defineSyncCollectionSchemas({
  resource: learningPlan,
  args: LearningSyncArgsSchema,
  item: LearningPlanItemSchema,
  meta: LearningPlanMetaSchema,
});

export const LearningGraphTransactionSchemas = defineSyncTransactionSchemas({
  transaction: learningGraphTransaction,
  args: LearningSyncArgsSchema,
  intent: LearningGraphIntentSchema,
});

export const LearningAttemptsTransactionSchemas = defineSyncTransactionSchemas({
  transaction: learningAttemptsTransaction,
  args: LearningSyncArgsSchema,
  intent: LearningAttemptsIntentSchema,
});

export const LearningProgramTransactionSchemas = defineSyncTransactionSchemas({
  transaction: learningProgramTransaction,
  args: LearningSyncArgsSchema,
  intent: LearningProgramIntentSchema,
});

export const LearningGraphSyncRequestSchema = LearningGraphSchemas.request;
export const LearningGraphSyncResponseSchema = LearningGraphSchemas.response;
export const LearningGraphUpdateSchema = LearningGraphSchemas.update;
export const LearningPlanSyncRequestSchema = LearningPlanSchemas.request;
export const LearningPlanSyncResponseSchema = LearningPlanSchemas.response;
export const LearningPlanUpdateSchema = LearningPlanSchemas.update;
export const LearningGraphTransactionRequestSchema = LearningGraphTransactionSchemas.request;
export const LearningGraphTransactionResponseSchema = LearningGraphTransactionSchemas.response;
export const LearningAttemptsTransactionRequestSchema = LearningAttemptsTransactionSchemas.request;
export const LearningAttemptsTransactionResponseSchema =
  LearningAttemptsTransactionSchemas.response;
export const LearningProgramTransactionRequestSchema = LearningProgramTransactionSchemas.request;
export const LearningProgramTransactionResponseSchema = LearningProgramTransactionSchemas.response;

function collectionPayloadSchemas<TItem extends z.ZodType, TMeta extends z.ZodType>(
  item: TItem,
  meta: TMeta,
) {
  const upserts = z.array(versionedItemSchema(item));
  return {
    snapshot: z.object({ items: upserts, meta }),
    delta: z.object({
      upserts,
      removals: z.array(VersionedRemovalSchema),
      meta: meta.optional(),
    }),
  };
}

const graphPayloads = collectionPayloadSchemas(LearningConceptViewSchema, LearningGraphMetaSchema);
const planPayloads = collectionPayloadSchemas(LearningPlanItemSchema, LearningPlanMetaSchema);

export const LearningGraphSnapshotSchema = graphPayloads.snapshot;
export const LearningGraphDeltaSchema = graphPayloads.delta;
export const LearningPlanSnapshotSchema = planPayloads.snapshot;
export const LearningPlanDeltaSchema = planPayloads.delta;
