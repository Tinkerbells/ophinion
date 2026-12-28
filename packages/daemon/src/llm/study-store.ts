import { createHash } from 'node:crypto';
import {
  ChatStudyMessageSchema,
  ExerciseActivitySchema,
  StudyStepSchema,
  StudyTutorRequestSchema,
  type ChatStudyMessage,
  type ExerciseItem,
  type ExercisePin,
  type LearningDocument,
  type StudyStep,
  type StudyTutorRequest,
} from '@ophinion/protocol/llm';
import { EXERCISE_STEP_JSON_MAX_BYTES, jsonBytes } from './chat-store-bounds.js';

function stableText(value: string): boolean {
  return !value.includes('\0') && !/[\ud800-\udfff]/u.test(value);
}

/** Node's SQLite reader stops at NUL; replace NUL and unpaired surrogates without truncating. */
function sanitizeText(value: string): string {
  return value.replaceAll('\0', '\ufffd').replace(/[\ud800-\udfff]/gu, '\ufffd');
}

function sanitizeJsonStrings<T>(value: T): T {
  if (typeof value === 'string') return sanitizeText(value) as T;
  if (Array.isArray(value)) return value.map(sanitizeJsonStrings) as T;
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) copy[key] = sanitizeJsonStrings(entry);
    return copy as T;
  }
  return value;
}

function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as unknown[];
    return (
      left.length === other.length && left.every((entry, index) => sameJson(entry, other[index]))
    );
  }
  const leftObject = left as Record<string, unknown>;
  const rightObject = right as Record<string, unknown>;
  const keys = Object.keys(leftObject);
  if (keys.length !== Object.keys(rightObject).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightObject, key) &&
      sameJson(leftObject[key], rightObject[key]),
  );
}

/** Ordered opaque option IDs are compared as saved, never as sets. */
export function sameSelection(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function documentIds(document: NonNullable<StudyTutorRequest['document']>): string[] {
  const ids = [document.occurrenceId];
  for (const block of document.blocks) {
    ids.push(block.id);
    if ('options' in block) {
      for (const option of block.options) ids.push(option.id);
    }
    if ('targets' in block) {
      for (const target of block.targets) ids.push(target.id);
    }
  }
  return ids;
}

function exerciseIdentifiers(exercise: NonNullable<StudyStep['exercise']>): string[] {
  const ids: string[] = [];
  if (exercise.modeOwner !== undefined) ids.push(exercise.modeOwner);
  for (const item of exercise.items) {
    ids.push(item.questionId, item.conceptId, item.conceptVersion);
    ids.push(...documentIds(item.document));
  }
  return ids;
}

function stepIdentifiers(step: StudyStep): string[] {
  const ids = [step.id, step.sessionId, step.conceptId, step.conceptVersion];
  if (step.tutorRequest !== undefined) {
    ids.push(step.tutorRequest.messageId, step.tutorRequest.callId, step.tutorRequest.modelId);
  }
  if (step.tutorRequest?.document !== undefined) {
    ids.push(...documentIds(step.tutorRequest.document));
  }
  if (step.selection !== undefined) ids.push(...step.selection);
  if (step.exercise !== undefined) ids.push(...exerciseIdentifiers(step.exercise));
  return ids;
}

function normalizedTutorRequest(
  request: NonNullable<StudyStep['tutorRequest']>,
): StudyTutorRequest {
  return {
    messageId: sanitizeText(request.messageId),
    callId: sanitizeText(request.callId),
    modelId: sanitizeText(request.modelId),
    ...(request.document === undefined ? {} : { document: sanitizeJsonStrings(request.document) }),
  };
}

/**
 * Validate and normalize a study step before storage. Returns undefined for invalid input.
 * Oversized submitted answers are refused by the protocol schema, never truncated.
 */
export function normalizeStudyStep(step: StudyStep): StudyStep | undefined {
  if (!StudyStepSchema.safeParse(step).success) return undefined;
  if (!stepIdentifiers(step).every(stableText)) return undefined;
  const normalized: StudyStep = {
    id: step.id,
    sessionId: step.sessionId,
    conceptId: step.conceptId,
    conceptVersion: sanitizeText(step.conceptVersion),
    title: sanitizeText(step.title),
    topic: sanitizeText(step.topic),
    prompt: sanitizeText(step.prompt),
    mode: step.mode,
    reason: step.reason,
    phase: step.phase,
    revision: step.revision,
    revealed: step.revealed,
    ...(step.answer === undefined ? {} : { answer: sanitizeText(step.answer) }),
    ...(step.reference === undefined ? {} : { reference: sanitizeText(step.reference) }),
    ...(step.outcome === undefined ? {} : { outcome: step.outcome }),
    ...(step.syncId === undefined ? {} : { syncId: step.syncId }),
    ...(step.readOnly === true ? { readOnly: true } : {}),
    ...(step.selection === undefined ? {} : { selection: [...step.selection] }),
    ...(step.tutorRequest === undefined
      ? {}
      : { tutorRequest: normalizedTutorRequest(step.tutorRequest) }),
    ...(step.exercise === undefined ? {} : { exercise: sanitizeJsonStrings(step.exercise) }),
  };
  if (!StudyStepSchema.safeParse(normalized).success) return undefined;
  if (normalized.exercise !== undefined && jsonBytes(normalized) > EXERCISE_STEP_JSON_MAX_BYTES)
    return undefined;
  return normalized;
}

function sameTutorRequest(
  left: StudyStep['tutorRequest'],
  right: StudyStep['tutorRequest'],
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.messageId === right.messageId &&
    left.callId === right.callId &&
    left.modelId === right.modelId &&
    sameJson(left.document, right.document)
  );
}

function sameExerciseItemIdentity(item: ExerciseItem, other: ExerciseItem): boolean {
  return (
    item.questionId === other.questionId &&
    item.questionRevision === other.questionRevision &&
    item.conceptId === other.conceptId &&
    item.conceptVersion === other.conceptVersion &&
    item.title === other.title &&
    item.mode === other.mode &&
    item.format === other.format &&
    item.origin === other.origin &&
    item.source === other.source &&
    item.repeat === other.repeat &&
    sameJson(item.document, other.document) &&
    sameJson(item.reasoning, other.reasoning)
  );
}

function sameExerciseIdentity(left: StudyStep['exercise'], right: StudyStep['exercise']): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind !== right.kind || right.items.length < left.items.length) return false;
  const appended = right.items.length === left.items.length + 1;
  if (left.kind === 'test' && right.items.length !== left.items.length) return false;
  if (appended) {
    // Practice transfer appends one distinct independent item after a scaffold or feedback
    // item. Tests keep a fixed item set, and no other practice growth is valid.
    if (
      left.kind !== 'practice' ||
      (left.stage !== 'scaffold' && left.stage !== 'feedback') ||
      right.stage !== 'answer' ||
      right.index !== left.items.length ||
      right.part !== 0
    )
      return false;
    const previous = left.items[left.items.length - 1];
    const first = left.items[0];
    const next = right.items[left.items.length];
    if (previous === undefined || first === undefined || next === undefined) return false;
    if (
      next.conceptId !== previous.conceptId ||
      next.conceptVersion !== previous.conceptVersion ||
      next.mode !== previous.mode ||
      next.conceptId !== first.conceptId ||
      next.conceptVersion !== first.conceptVersion ||
      next.mode !== first.mode
    )
      return false;
    if (left.items.some((item) => item.questionId === next.questionId)) return false;
    // A transfer keeps every earlier item exactly as it was; only the new item is added.
    return left.items.every((item, index) => sameJson(item, right.items[index]));
  } else if (right.items.length !== left.items.length) {
    return false;
  }
  return left.items.every((item, index) => {
    const other = right.items[index];
    return other !== undefined && sameExerciseItemIdentity(item, other);
  });
}

export function sameExerciseActivity(
  left: StudyStep['exercise'],
  right: StudyStep['exercise'],
): boolean {
  return sameJson(left, right);
}

export function sameImmutableStudyFields(left: StudyStep, right: StudyStep): boolean {
  return (
    left.conceptId === right.conceptId &&
    left.conceptVersion === right.conceptVersion &&
    left.title === right.title &&
    left.topic === right.topic &&
    left.prompt === right.prompt &&
    left.mode === right.mode &&
    left.reason === right.reason &&
    sameTutorRequest(left.tutorRequest, right.tutorRequest) &&
    sameExerciseIdentity(left.exercise, right.exercise)
  );
}

export function sameStudySnapshot(left: StudyStep, right: StudyStep): boolean {
  return (
    sameImmutableStudyFields(left, right) &&
    left.phase === right.phase &&
    left.revision === right.revision &&
    left.answer === right.answer &&
    sameSelection(left.selection, right.selection) &&
    left.revealed === right.revealed &&
    left.reference === right.reference &&
    left.outcome === right.outcome &&
    left.syncId === right.syncId &&
    (left.readOnly === true) === (right.readOnly === true) &&
    sameJson(left.exercise, right.exercise)
  );
}

type Row = Record<string, unknown>;

function optionalText(value: unknown): string | undefined | null {
  if (value === null || value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

function rowFlag(value: unknown): boolean | undefined {
  if (value === 0) return false;
  return value === 1 ? true : undefined;
}

function optionalSyncId(value: unknown): number | undefined | null {
  if (value === null || value === undefined) return undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function optionalSelection(value: unknown): string[] | undefined | null {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\0')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const selection: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'string') return null;
    selection.push(entry);
  }
  return selection;
}

function optionalExercise(value: unknown): StudyStep['exercise'] | undefined | null {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\0')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const result = ExerciseActivitySchema.safeParse(parsed);
  return result.success ? result.data : null;
}

function optionalTutorRequest(value: unknown): StudyTutorRequest | undefined | null {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\0')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (!keys.every((key) => ['messageId', 'callId', 'modelId', 'document'].includes(key)))
    return null;
  const result = StudyTutorRequestSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** Decode one projected study step row; undefined marks a malformed stored row. */
export function studyStepFromRow(row: Row, expectedSessionId?: string): StudyStep | undefined {
  const revealed = rowFlag(row.revealed);
  const readOnly = rowFlag(row.readOnly);
  if (revealed === undefined || readOnly === undefined || typeof row.revision !== 'number')
    return undefined;
  const answer = optionalText(row.answer);
  const reference = optionalText(row.reference);
  const outcome = optionalText(row.outcome);
  const syncId = optionalSyncId(row.syncId);
  const selection = optionalSelection(row.selection);
  const tutorRequest = optionalTutorRequest(row.tutorRequest);
  const exercise = optionalExercise(row.exercise);
  if (
    answer === null ||
    reference === null ||
    outcome === null ||
    syncId === null ||
    selection === null ||
    tutorRequest === null ||
    exercise === null
  )
    return undefined;
  const step: StudyStep = {
    id: row.id as string,
    sessionId: row.sessionId as string,
    conceptId: row.conceptId as string,
    conceptVersion: row.conceptVersion as string,
    title: row.title as string,
    topic: row.topic as string,
    prompt: row.prompt as string,
    mode: row.mode as StudyStep['mode'],
    reason: row.reason as StudyStep['reason'],
    phase: row.phase as StudyStep['phase'],
    revision: row.revision,
    revealed,
    ...(answer === undefined ? {} : { answer }),
    ...(reference === undefined ? {} : { reference }),
    ...(outcome === undefined ? {} : { outcome: outcome as StudyStep['outcome'] }),
    ...(syncId === undefined ? {} : { syncId }),
    ...(selection === undefined ? {} : { selection }),
    ...(readOnly ? { readOnly: true } : {}),
    ...(tutorRequest === undefined ? {} : { tutorRequest }),
    ...(exercise === undefined ? {} : { exercise }),
  };
  if (expectedSessionId !== undefined && step.sessionId !== expectedSessionId) return undefined;
  if (!StudyStepSchema.safeParse(step).success) return undefined;
  return step;
}

function withdrawnDocument(pin: ExercisePin): LearningDocument {
  const id = createHash('sha256')
    .update(`${pin.questionId}\0${pin.questionRevision}`)
    .digest('hex')
    .slice(0, 16);
  return {
    version: 1,
    occurrenceId: `withdrawn-${id}`,
    blocks: [{ id: 'withdrawn', kind: 'markdown', text: 'Source withdrawn' }],
  };
}

/**
 * Hide withdrawn sourced items from a projected study step. Other items in a test stay visible.
 * The returned step is a fresh value; the input is never mutated.
 */
export function redactWithdrawnStep(
  step: StudyStep,
  withdrawn: (pin: ExercisePin) => boolean,
): StudyStep {
  const exercise = step.exercise;
  if (exercise === undefined) return step;
  let changed = false;
  const items = exercise.items.map((item) => {
    if (item.origin !== 'sourced') return item;
    const pin: ExercisePin = {
      questionId: item.questionId,
      questionRevision: item.questionRevision,
    };
    if (!withdrawn(pin)) return item;
    changed = true;
    const redacted = {
      ...item,
      title: 'Source withdrawn',
      document: withdrawnDocument(pin),
      reasoning: [],
      reasons: [],
    };
    delete redacted.answer;
    delete redacted.selection;
    delete redacted.feedback;
    delete redacted.source;
    return redacted;
  });
  if (!changed) return step;
  const current = exercise.items[exercise.index];
  const currentWithdrawn = current !== undefined && items[exercise.index] !== current;
  const activity = { ...exercise, items };
  if (currentWithdrawn) delete activity.help;
  // A transfer can carry a scaffold response from an earlier item in this practice.
  delete activity.scaffoldAnswer;
  const redactedStep: StudyStep = { ...step, exercise: activity };
  delete redactedStep.answer;
  delete redactedStep.selection;
  delete redactedStep.reference;
  return redactedStep;
}

/**
 * Hide released feedback, help and responses for earlier exercises while a repeated item is
 * withheld by an active test. Active test items themselves stay untouched.
 */
export function maskTestHistoryStep(
  step: StudyStep,
  withheld: (pin: ExercisePin) => boolean,
): StudyStep {
  const exercise = step.exercise;
  if (exercise === undefined) return step;
  if (exercise.kind === 'test' && (exercise.stage === 'answer' || exercise.stage === 'reasoning'))
    return step;
  let changed = false;
  const items = exercise.items.map((item) => {
    const pin: ExercisePin = {
      questionId: item.questionId,
      questionRevision: item.questionRevision,
    };
    if (!withheld(pin)) return item;
    changed = true;
    const masked = { ...item, reasons: [] };
    delete masked.answer;
    delete masked.selection;
    delete masked.feedback;
    delete masked.rating;
    return masked;
  });
  if (!changed) return step;
  const activity = { ...exercise, items };
  delete activity.help;
  delete activity.scaffoldAnswer;
  delete activity.notice;
  const maskedStep: StudyStep = { ...step, exercise: activity };
  delete maskedStep.answer;
  delete maskedStep.selection;
  delete maskedStep.reference;
  return maskedStep;
}

/** Build and validate the immutable transcript card for a projected study step. */
export function studyMessage(
  step: StudyStep,
  meta: { id: string; turnId: string; seq: number; createdAt: string; truncated?: boolean },
): ChatStudyMessage | undefined {
  const message: ChatStudyMessage = {
    id: meta.id,
    turnId: meta.turnId,
    seq: meta.seq,
    role: 'study',
    step,
    text: step.title,
    createdAt: meta.createdAt,
    ...(meta.truncated ? { truncated: true } : {}),
  };
  return ChatStudyMessageSchema.safeParse(message).success ? message : undefined;
}
