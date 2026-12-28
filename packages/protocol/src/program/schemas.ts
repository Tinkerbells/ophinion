import { z } from 'zod';
import {
  PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
  PROGRAM_CONCEPT_ID_MAX_LENGTH,
  PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
  PROGRAM_CONCEPT_STATUSES,
  PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
  PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_DIAGNOSTIC_CODES,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_SCHEMA_VERSION,
  type ProgramDiagnostic,
  type ProgramDiagnosticCode,
  type ProgramDocument,
  type ProgramDiff,
} from '@ophinion/program';
import { LLM_IDEMPOTENCY_KEY_MAX_LENGTH, LLM_TIMESTAMP_MAX_LENGTH } from '../llm/descriptor.js';
import { TaskBudgetSchema, TaskRouteSchema } from '../llm/schemas.js';
import {
  PROGRAM_GENERATION_DIAGNOSTICS_MAX_COUNT,
  PROGRAM_GENERATION_DIAGNOSTIC_PATH_MAX_LENGTH,
  PROGRAM_GENERATION_ERROR_CODE_MAX_LENGTH,
  PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH,
  PROGRAM_GENERATION_GOAL_MAX_LENGTH,
  PROGRAM_GENERATION_ID_MAX_LENGTH,
  PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH,
  PROGRAM_GENERATION_LIST_MAX_LIMIT,
  PROGRAM_GENERATION_MATERIAL_MAX_LENGTH,
  PROGRAM_GENERATION_MAX_ATTEMPTS,
  PROGRAM_GENERATION_STATUSES,
  PROGRAM_GENERATION_TITLE_MAX_LENGTH,
  type ProgramGenerationError,
  type ProgramGenerationRecord,
} from './descriptor.js';

const nonBlank = (value: string) => value.trim().length > 0;

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function containsNullChar(value: string): boolean {
  return value.includes('\u0000');
}

const generationId = () =>
  z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_ID_MAX_LENGTH)
    .refine(nonBlank, { message: 'id must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'id must not contain control characters',
    });

const timestamp = () =>
  z
    .string()
    .min(1)
    .max(LLM_TIMESTAMP_MAX_LENGTH)
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      message: 'must be a valid ISO timestamp',
    });

const boundedText = (maxLength: number, label: string) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(nonBlank, { message: `${label} must not be blank` })
    .refine((value) => !containsNullChar(value), {
      message: `${label} must not contain NUL characters`,
    });

const materialTitle = () =>
  z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'title must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'title must not contain control characters',
    });

const conceptId = () =>
  z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_ID_MAX_LENGTH)
    .refine(nonBlank, { message: 'concept id must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'concept id must not contain control characters',
    });

const conceptTitle = () =>
  z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TITLE_MAX_LENGTH)
    .refine(nonBlank, { message: 'concept title must not be blank' });

const conceptTopic = () =>
  z
    .string()
    .min(1)
    .max(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH)
    .refine(nonBlank, { message: 'concept topic must not be blank' });

const diagnosticCodes = Object.values(PROGRAM_DIAGNOSTIC_CODES) as [
  ProgramDiagnosticCode,
  ...ProgramDiagnosticCode[],
];

export const ProgramGenerationSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('goal'),
    text: boundedText(PROGRAM_GENERATION_GOAL_MAX_LENGTH, 'goal text'),
  }),
  z.strictObject({
    kind: z.literal('material'),
    title: materialTitle().optional(),
    text: boundedText(PROGRAM_GENERATION_MATERIAL_MAX_LENGTH, 'material text'),
  }),
  z.strictObject({
    kind: z.literal('chat'),
    sessionId: generationId(),
  }),
]);

export const ProgramGenerationSourceSummarySchema = z.strictObject({
  kind: z.enum(['goal', 'material', 'chat']),
  chatSessionId: generationId().optional(),
  title: materialTitle().optional(),
});

export const ProgramGenerationRequestSchema = z.strictObject({
  source: ProgramGenerationSourceSchema,
  instruction: boundedText(PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH, 'instruction').optional(),
  route: TaskRouteSchema.optional(),
  idempotencyKey: z
    .string()
    .min(1)
    .max(LLM_IDEMPOTENCY_KEY_MAX_LENGTH)
    .refine(nonBlank, { message: 'idempotencyKey must not be blank' }),
  budget: TaskBudgetSchema.optional(),
  deadlineAt: timestamp().optional(),
});

export const ProgramGenerationErrorSchema: z.ZodType<ProgramGenerationError> = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_ERROR_CODE_MAX_LENGTH)
    .refine(nonBlank, { message: 'error code must not be blank' })
    .refine((value) => !containsControlChar(value), {
      message: 'error code must not contain control characters',
    }),
  message: z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH)
    .refine(nonBlank, { message: 'error message must not be blank' })
    .refine((value) => !containsNullChar(value), {
      message: 'error message must not contain NUL characters',
    }),
  retryable: z.boolean(),
});

export const ProgramDiagnosticSchema: z.ZodType<ProgramDiagnostic> = z.strictObject({
  code: z.enum(diagnosticCodes),
  message: z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH)
    .refine(nonBlank, { message: 'diagnostic message must not be blank' }),
  path: z
    .string()
    .min(1)
    .max(PROGRAM_GENERATION_DIAGNOSTIC_PATH_MAX_LENGTH)
    .refine(nonBlank, { message: 'diagnostic path must not be blank' }),
  conceptId: conceptId().optional(),
});

const ProgramConceptSchema = z.strictObject({
  id: conceptId(),
  title: conceptTitle(),
  description: z.string().max(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH).optional(),
  topic: conceptTopic(),
  prerequisites: z.array(conceptId()).max(PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT),
});

export const ProgramDocumentSchema: z.ZodType<ProgramDocument> = z.strictObject({
  schemaVersion: z.literal(PROGRAM_SCHEMA_VERSION),
  program: z
    .string()
    .min(1)
    .max(PROGRAM_ID_MAX_LENGTH)
    .regex(PROGRAM_ID_PATTERN, { message: 'program must match the program id pattern' }),
  concepts: z.array(ProgramConceptSchema).min(1).max(PROGRAM_CONCEPTS_MAX_COUNT),
});

const conceptIdList = () => z.array(conceptId()).max(PROGRAM_CONCEPTS_MAX_COUNT);
const diffCount = () => z.number().int().min(0).max(PROGRAM_CONCEPTS_MAX_COUNT);

const ProgramConceptDiffSchema = z.strictObject({
  id: conceptId(),
  status: z.enum(PROGRAM_CONCEPT_STATUSES),
  fields: z.strictObject({
    title: z
      .strictObject({
        from: z.string().min(1).max(PROGRAM_CONCEPT_TITLE_MAX_LENGTH),
        to: z.string().min(1).max(PROGRAM_CONCEPT_TITLE_MAX_LENGTH),
      })
      .optional(),
    description: z
      .strictObject({
        from: z.string().max(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH).nullable(),
        to: z.string().max(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH).nullable(),
      })
      .optional(),
    topic: z
      .strictObject({
        from: z.string().min(1).max(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH),
        to: z.string().min(1).max(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH),
      })
      .optional(),
  }),
  prerequisites: z.strictObject({
    added: z.array(conceptId()).max(PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT),
    removed: z.array(conceptId()).max(PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT),
  }),
});

export const ProgramDiffSchema: z.ZodType<ProgramDiff> = z.strictObject({
  concepts: z.array(ProgramConceptDiffSchema).max(PROGRAM_CONCEPTS_MAX_COUNT),
  created: conceptIdList(),
  updated: conceptIdList(),
  unchanged: conceptIdList(),
  prerequisitesChanged: conceptIdList(),
  summary: z.strictObject({
    created: diffCount(),
    updated: diffCount(),
    unchanged: diffCount(),
    prerequisitesChanged: diffCount(),
  }),
});

export const ProgramGenerationRecordSchema: z.ZodType<ProgramGenerationRecord> = z.strictObject({
  id: generationId(),
  source: ProgramGenerationSourceSummarySchema,
  instruction: boundedText(PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH, 'instruction').optional(),
  status: z.enum(PROGRAM_GENERATION_STATUSES),
  attempts: z.number().int().min(0).max(PROGRAM_GENERATION_MAX_ATTEMPTS),
  maxAttempts: z.number().int().min(1).max(PROGRAM_GENERATION_MAX_ATTEMPTS),
  document: ProgramDocumentSchema.optional(),
  digest: z
    .string()
    .regex(/^[0-9a-f]{64}$/, { message: 'digest must be a lowercase SHA-256 hex digest' })
    .optional(),
  diff: ProgramDiffSchema.optional(),
  diagnostics: z
    .array(ProgramDiagnosticSchema)
    .max(PROGRAM_GENERATION_DIAGNOSTICS_MAX_COUNT)
    .optional(),
  error: ProgramGenerationErrorSchema.optional(),
  taskId: generationId().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
  finishedAt: timestamp().nullable().optional(),
  appliedAt: timestamp().nullable().optional(),
  rejectedAt: timestamp().nullable().optional(),
  appliedSyncId: z.number().int().nonnegative().nullable().optional(),
});

export const ProgramGenerationIdArgsSchema = z.strictObject({
  generationId: generationId(),
});

export const ProgramGenerationListArgsSchema = z.strictObject({
  limit: z.number().int().min(1).max(PROGRAM_GENERATION_LIST_MAX_LIMIT).optional(),
});

export const ProgramGenerationListResultSchema = z.strictObject({
  generations: z.array(ProgramGenerationRecordSchema).max(PROGRAM_GENERATION_LIST_MAX_LIMIT),
});
