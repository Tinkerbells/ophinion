// Durable learning-step confirmation parsing, binding and receipt projection helpers.

import { createHash } from 'node:crypto';
import type {
  AttemptInput,
  AttemptMode,
  AttemptOutcome,
  AttemptRecordedPayload,
  ExerciseEvidence,
} from '@ophinion/protocol/learning/descriptor';
import {
  AttemptInputSchema,
  AttemptModeSchema,
  AttemptOutcomeSchema,
  ConceptIdSchema,
  ConceptVersionSchema,
  ExerciseEvidenceSchema,
  StudyStepIdSchema,
  StudyStepRevisionSchema,
} from '@ophinion/protocol/learning/schemas';
import { SyncDomainError } from '../sync/errors.js';
import { LEARNING_DOMAIN_CODES } from './model.js';

export interface StudyPlanOptions {
  reviewOnly: boolean;
  excludeTopics: string[];
}

export type StudyAttemptInput = AttemptInput & { exercise?: ExerciseEvidence };

export interface ConfirmStudyStepInput {
  stepId: string;
  revision: number;
  conceptVersion: string;
  attempt: StudyAttemptInput;
}

export interface StudyStepReceipt {
  stepId: string;
  revision: number;
  conceptId: string;
  conceptVersion: string;
  mode: AttemptMode;
  outcome: AttemptOutcome;
  syncId: number;
  binding: string;
}

export interface StudyReceiptSummary {
  revision: number;
  outcome: AttemptOutcome;
  syncId: number;
}

export interface NormalizedStudyConfirmation {
  stepId: string;
  revision: number;
  conceptVersion: string;
  attempt: StudyAttemptInput;
  binding: string;
}

export type StudyConfirmationParse =
  { ok: true; value: NormalizedStudyConfirmation } | { ok: false; error: SyncDomainError };

const BINDING_PATTERN = /^[0-9a-f]{64}$/;
const STUDY_ATTEMPT_MODES: Record<string, true> = { recall: true, diagnostic: true };
const StudyAttemptInputSchema = AttemptInputSchema.extend({
  exercise: ExerciseEvidenceSchema.optional(),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function invalidInput(message: string): SyncDomainError {
  return new SyncDomainError({
    code: 'invalid_request',
    message,
    domainCode: LEARNING_DOMAIN_CODES.invalidInput,
  });
}

function canonicalExerciseEvidence(exercise: ExerciseEvidence): ExerciseEvidence {
  return {
    questionId: exercise.questionId,
    questionRevision: exercise.questionRevision,
    format: exercise.format,
    assistance: exercise.assistance,
  };
}

export function canonicalStudyAttempt(attempt: StudyAttemptInput): StudyAttemptInput {
  return {
    conceptId: attempt.conceptId,
    mode: attempt.mode,
    outcome: attempt.outcome,
    ...(attempt.sessionId !== undefined ? { sessionId: attempt.sessionId } : {}),
    ...(attempt.selfExplanation !== undefined ? { selfExplanation: attempt.selfExplanation } : {}),
    ...(attempt.answeredAt !== undefined ? { answeredAt: attempt.answeredAt } : {}),
    ...(attempt.exercise !== undefined
      ? { exercise: canonicalExerciseEvidence(attempt.exercise) }
      : {}),
  };
}

/** Stable digest over the normalized confirmation payload; excludes generated attempt ids/times. */
export function studyConfirmationBinding(input: {
  stepId: string;
  revision: number;
  conceptVersion: string;
  attempt: StudyAttemptInput;
}): string {
  const canonical = JSON.stringify({
    stepId: input.stepId,
    stepRevision: input.revision,
    conceptVersion: input.conceptVersion,
    attempt: canonicalStudyAttempt(input.attempt),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function parseConfirmStudyStepInput(raw: unknown): StudyConfirmationParse {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: invalidInput('Invalid study confirmation input') };
  }
  const stepId = StudyStepIdSchema.safeParse(raw.stepId);
  const revision = StudyStepRevisionSchema.safeParse(raw.revision);
  const conceptVersion = ConceptVersionSchema.safeParse(raw.conceptVersion);
  const attempt = StudyAttemptInputSchema.safeParse(raw.attempt);
  if (!stepId.success || !revision.success || !conceptVersion.success || !attempt.success) {
    return { ok: false, error: invalidInput('Invalid study confirmation input') };
  }
  if (attempt.data.exercise === undefined && STUDY_ATTEMPT_MODES[attempt.data.mode] !== true) {
    return {
      ok: false,
      error: invalidInput('Study attempts require recall or diagnostic mode'),
    };
  }
  if (
    attempt.data.mode === 'recall' &&
    (attempt.data.selfExplanation === undefined || attempt.data.selfExplanation.trim().length === 0)
  ) {
    return { ok: false, error: invalidInput('Recall attempts require a nonblank answer') };
  }
  const normalizedAttempt = canonicalStudyAttempt(attempt.data);
  const binding = studyConfirmationBinding({
    stepId: stepId.data,
    revision: revision.data,
    conceptVersion: conceptVersion.data,
    attempt: normalizedAttempt,
  });
  return {
    ok: true,
    value: {
      stepId: stepId.data,
      revision: revision.data,
      conceptVersion: conceptVersion.data,
      attempt: normalizedAttempt,
      binding,
    },
  };
}

export function studyStepReceiptFromAttemptPayload(
  payload: AttemptRecordedPayload,
  syncId: number,
): StudyStepReceipt | null {
  const { stepId, stepRevision, conceptVersion } = payload;
  if (stepId === undefined && stepRevision === undefined && conceptVersion === undefined) {
    return null;
  }
  if (stepId === undefined || stepRevision === undefined || conceptVersion === undefined) {
    return null;
  }
  if (!isPositiveSafeInteger(syncId)) return null;
  const parsedStepId = StudyStepIdSchema.safeParse(stepId);
  const parsedRevision = StudyStepRevisionSchema.safeParse(stepRevision);
  const parsedVersion = ConceptVersionSchema.safeParse(conceptVersion);
  const parsedMode = AttemptModeSchema.safeParse(payload.mode);
  const parsedOutcome = AttemptOutcomeSchema.safeParse(payload.outcome);
  const parsedConceptId = ConceptIdSchema.safeParse(payload.conceptId);
  if (
    !parsedStepId.success ||
    !parsedRevision.success ||
    !parsedVersion.success ||
    !parsedMode.success ||
    !parsedOutcome.success ||
    !parsedConceptId.success
  ) {
    return null;
  }
  let exercise: ExerciseEvidence | undefined;
  if (payload.exercise !== undefined) {
    const parsedExercise = ExerciseEvidenceSchema.safeParse(payload.exercise);
    if (!parsedExercise.success) return null;
    exercise = parsedExercise.data;
  }
  const attempt = canonicalStudyAttempt({
    conceptId: parsedConceptId.data,
    mode: parsedMode.data,
    outcome: parsedOutcome.data,
    ...(payload.sessionId !== undefined ? { sessionId: payload.sessionId } : {}),
    ...(payload.selfExplanation !== undefined ? { selfExplanation: payload.selfExplanation } : {}),
    ...(payload.answeredAt !== undefined ? { answeredAt: payload.answeredAt } : {}),
    ...(exercise !== undefined ? { exercise } : {}),
  });
  return {
    stepId: parsedStepId.data,
    revision: parsedRevision.data,
    conceptId: parsedConceptId.data,
    conceptVersion: parsedVersion.data,
    mode: parsedMode.data,
    outcome: parsedOutcome.data,
    syncId,
    binding: studyConfirmationBinding({
      stepId: parsedStepId.data,
      revision: parsedRevision.data,
      conceptVersion: parsedVersion.data,
      attempt,
    }),
  };
}

export function parseStudyStepReceipts(raw: unknown): StudyStepReceipt[] | null {
  if (!Array.isArray(raw)) return null;
  const receipts: StudyStepReceipt[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainRecord(entry)) return null;
    const stepId = StudyStepIdSchema.safeParse(entry.stepId);
    const revision = StudyStepRevisionSchema.safeParse(entry.revision);
    const conceptId = ConceptIdSchema.safeParse(entry.conceptId);
    const conceptVersion = ConceptVersionSchema.safeParse(entry.conceptVersion);
    const mode = AttemptModeSchema.safeParse(entry.mode);
    const outcome = AttemptOutcomeSchema.safeParse(entry.outcome);
    const binding = entry.binding;
    if (
      !stepId.success ||
      !revision.success ||
      !conceptId.success ||
      !conceptVersion.success ||
      !mode.success ||
      !outcome.success ||
      !isPositiveSafeInteger(entry.syncId) ||
      typeof binding !== 'string' ||
      !BINDING_PATTERN.test(binding) ||
      seen.has(stepId.data)
    ) {
      return null;
    }
    seen.add(stepId.data);
    receipts.push({
      stepId: stepId.data,
      revision: revision.data,
      conceptId: conceptId.data,
      conceptVersion: conceptVersion.data,
      mode: mode.data,
      outcome: outcome.data,
      syncId: entry.syncId,
      binding,
    });
  }
  return receipts;
}

export function sameStudyStepReceipt(left: StudyStepReceipt, right: StudyStepReceipt): boolean {
  return (
    left.stepId === right.stepId &&
    left.revision === right.revision &&
    left.conceptId === right.conceptId &&
    left.conceptVersion === right.conceptVersion &&
    left.mode === right.mode &&
    left.outcome === right.outcome &&
    left.syncId === right.syncId &&
    left.binding === right.binding
  );
}

export type StudyReceiptMerge = 'added' | 'same' | 'conflict';

export function mergeStudyStepReceipt(
  receipts: Map<string, StudyStepReceipt>,
  receipt: StudyStepReceipt,
): StudyReceiptMerge {
  const existing = receipts.get(receipt.stepId);
  if (existing === undefined) {
    receipts.set(receipt.stepId, receipt);
    return 'added';
  }
  return sameStudyStepReceipt(existing, receipt) ? 'same' : 'conflict';
}

export function studyStepReceiptsForSnapshot(
  receipts: ReadonlyMap<string, StudyStepReceipt>,
): StudyStepReceipt[] {
  return Array.from(receipts.values())
    .sort((left, right) => {
      if (left.stepId === right.stepId) return 0;
      return left.stepId < right.stepId ? -1 : 1;
    })
    .map((receipt) => ({ ...receipt }));
}

export function studyReceiptSummary(receipt: StudyStepReceipt): StudyReceiptSummary {
  return {
    revision: receipt.revision,
    outcome: receipt.outcome,
    syncId: receipt.syncId,
  };
}
