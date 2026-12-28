// Review wire projection for tutor program actions. Kept outside schemas.ts so llm schemas do
// not import program schemas, which import shared task route/budget schemas back from llm.

import { z } from 'zod';
import { ProgramGenerationRecordSchema } from '../program/schemas.js';
import type { TutorProgramReview } from './descriptor.js';
import { TutorProgramSchema, TutorReviewTokenSchema } from './schemas.js';

export const TutorProgramReviewSchema: z.ZodType<TutorProgramReview> = z
  .strictObject({
    program: TutorProgramSchema,
    record: ProgramGenerationRecordSchema,
    reviewToken: TutorReviewTokenSchema.optional(),
  })
  .superRefine((review, ctx) => {
    if (review.program.generationId !== review.record.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['program', 'generationId'],
        message: 'tutor program generationId must match the record id',
      });
    }
  });
