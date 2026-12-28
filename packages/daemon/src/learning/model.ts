// Pure learning-domain validation, deterministic reduction, mastery/schedule derivation and plan
// computation. No filesystem, clock or sync side effects live here.

import {
  PROGRAM_DIAGNOSTIC_CODES,
  programDocumentDigest,
  sha256Hex,
  validateProgramDocument,
  type ProgramConcept,
  type ProgramDiagnostic,
  type ProgramDocument,
} from '@ophinion/program';
import {
  ATTEMPT_OUTCOMES,
  ATTEMPT_RECORDED_EVENT_TYPE,
  CONCEPT_PREREQUISITES_SET_EVENT_TYPE,
  CONCEPT_REMOVED_EVENT_TYPE,
  CONCEPT_UPSERTED_EVENT_TYPE,
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_CONCEPT_ID_MAX_LENGTH,
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_CONCEPT_TOPIC_MAX_LENGTH,
  LEARNING_CONCEPT_VERSION_MAX_LENGTH,
  LEARNING_CONCEPTS_MAX_COUNT,
  LEARNING_DAY_MS,
  LEARNING_DEFAULT_TOPIC,
  LEARNING_INTERVAL_DAYS,
  LEARNING_MASTERED_STAGE,
  LEARNING_MAX_STAGE,
  LEARNING_PLAN_DEFAULT_LIMIT,
  LEARNING_PLAN_MAX_LIMIT,
  LEARNING_PREREQUISITES_MAX_COUNT,
  LEARNING_TIMESTAMP_MAX_LENGTH,
  MASTERY_SOURCES,
  PROGRAM_APPLIED_EVENT_TYPE,
  type AttemptInput,
  type AttemptOutcome,
  type AttemptRecordedEvent,
  type AttemptRecordedPayload,
  type ConceptUpsertedEvent,
  type ConceptUpsertedPayload,
  type ExerciseEvidence,
  type LearningConcept,
  type LearningConceptView,
  type LearningGraphIntent,
  type LearningJournalEvent,
  type LearningJournalRecord,
  type LearningPlanItem,
  type LearningPlanMeta,
  type MasterySource,
  type MasteryState,
  type ProgramAppliedEvent,
  type ProgramAppliedPayload,
} from '@ophinion/protocol/learning/descriptor';
import {
  AttemptIdSchema,
  ExerciseEvidenceSchema,
  LearningAttemptsIntentSchema,
  LearningGraphIntentSchema,
} from '@ophinion/protocol/learning/schemas';
import { SyncDomainError } from '../sync/errors.js';

export const LEARNING_DOMAIN_CODES = {
  invalidInput: 'learning.invalid_input',
  conceptMissing: 'learning.concept_missing',
  prerequisiteMissing: 'learning.prerequisite_missing',
  prerequisiteCycle: 'learning.prerequisite_cycle',
  hasDependents: 'learning.has_dependents',
  conceptsLimit: 'learning.concepts_limit',
  invalidProgram: 'learning.invalid_program',
  programDrift: 'learning.program_drift',
  studyStepConflict: 'learning.study_step_conflict',
  conceptVersionMismatch: 'learning.concept_version_mismatch',
  conceptLocked: 'learning.concept_locked',
  conceptNotEligible: 'learning.concept_not_eligible',
} as const;

export interface ConceptEvidence {
  attemptCount: number;
  lastAttemptAt: string | null;
  lastOutcome: AttemptOutcome | null;
  stage: number;
  dueAt: string | null;
  needsReexplanation: boolean;
  masterySource: MasterySource | null;
  diagnosticMastered: boolean;
  lastDiagnosticOutcome: AttemptOutcome | null;
}

export interface LearningConceptState {
  id: string;
  title: string;
  description?: string;
  topic: string;
  prerequisites: string[];
  createdAt: string;
  updatedAt: string;
  /** Opaque incarnation/content version used to pin learning steps. */
  version?: string;
}

export interface LearningState {
  concepts: Map<string, LearningConceptState>;
  evidence: Map<string, ConceptEvidence>;
}

export interface SerializedConceptState extends LearningConceptState {
  evidence: ConceptEvidence;
}

export interface SerializedLearningState {
  concepts: SerializedConceptState[];
}

export interface LearningPlanResult {
  items: LearningPlanItem[];
  meta: LearningPlanMeta;
}

export function createInitialState(): LearningState {
  return { concepts: new Map(), evidence: new Map() };
}

/** Deterministic version for a concept restored from a snapshot that predates concept versions. */
export function legacyConceptVersion(createdAt: string): string {
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? `legacy:${ms}` : 'legacy:invalid';
}

export function conceptVersionOf(concept: LearningConceptState): string {
  return concept.version ?? legacyConceptVersion(concept.createdAt);
}

export function conceptVersionFor(state: LearningState, conceptId: string): string | undefined {
  const concept = state.concepts.get(conceptId);
  return concept === undefined ? undefined : conceptVersionOf(concept);
}

function nextConceptVersion(seq: number): string {
  return `v1:${seq}`;
}

export function initialEvidence(): ConceptEvidence {
  return {
    attemptCount: 0,
    lastAttemptAt: null,
    lastOutcome: null,
    stage: 0,
    dueAt: null,
    needsReexplanation: false,
    masterySource: null,
    diagnosticMastered: false,
    lastDiagnosticOutcome: null,
  };
}

export function intervalDaysForStage(stage: number): number {
  if (!Number.isSafeInteger(stage) || stage < 0 || stage > LEARNING_MAX_STAGE) {
    throw new RangeError(`Mastery stage must be an integer between 0 and ${LEARNING_MAX_STAGE}`);
  }
  return LEARNING_INTERVAL_DAYS[stage] ?? 0;
}

export function masteryForEvidence(evidence: ConceptEvidence): MasteryState {
  if (evidence.attemptCount === 0) return 'unseen';
  if (evidence.diagnosticMastered || evidence.stage >= LEARNING_MASTERED_STAGE) return 'mastered';
  if (evidence.stage >= 1 && !evidence.needsReexplanation) return 'reviewing';
  return 'learning';
}

function cloneState(state: LearningState): LearningState {
  return {
    concepts: new Map(state.concepts),
    evidence: new Map(state.evidence),
  };
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function timestampMs(value: string, context: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${context} has an invalid timestamp`);
  return ms;
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function failedEvidence(
  current: ConceptEvidence,
  outcome: AttemptOutcome,
  recordedAt: string,
  diagnostic: boolean,
): ConceptEvidence {
  return {
    ...current,
    attemptCount: current.attemptCount + 1,
    lastAttemptAt: recordedAt,
    lastOutcome: outcome,
    stage: 0,
    dueAt: recordedAt,
    needsReexplanation: true,
    masterySource: null,
    diagnosticMastered: false,
    lastDiagnosticOutcome: diagnostic ? outcome : current.lastDiagnosticOutcome,
  };
}

function upsertConceptState(
  state: LearningState,
  concept: LearningConcept,
  recordedAt: string,
  seq: number,
): void {
  const existing = state.concepts.get(concept.id);
  if (existing) {
    const sameFields =
      existing.title === concept.title &&
      existing.description === concept.description &&
      existing.topic === concept.topic;
    state.concepts.set(concept.id, {
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: existing.prerequisites,
      createdAt: existing.createdAt,
      updatedAt: recordedAt,
      version: sameFields ? conceptVersionOf(existing) : nextConceptVersion(seq),
    });
  } else {
    state.concepts.set(concept.id, {
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: [],
      createdAt: recordedAt,
      updatedAt: recordedAt,
      version: nextConceptVersion(seq),
    });
  }
  if (!state.evidence.has(concept.id)) state.evidence.set(concept.id, initialEvidence());
}

function prerequisiteSetState(
  state: LearningState,
  conceptId: string,
  prerequisites: readonly string[],
  recordedAt: string,
  seq: number,
): void {
  const existing = state.concepts.get(conceptId);
  if (!existing) {
    throw new Error(`Learning journal record ${seq} sets prerequisites for an unknown concept`);
  }
  state.concepts.set(existing.id, {
    ...existing,
    prerequisites: [...prerequisites],
    updatedAt: recordedAt,
  });
}

function removeConceptState(state: LearningState, conceptId: string, seq: number): void {
  if (!state.concepts.has(conceptId)) {
    throw new Error(`Learning journal record ${seq} removes an unknown concept`);
  }
  state.concepts.delete(conceptId);
  state.evidence.delete(conceptId);
}

function masterySourceForCorrect(diagnosticMastered: boolean, stage: number): MasterySource | null {
  if (diagnosticMastered) return 'diagnostic';
  return stage >= LEARNING_MASTERED_STAGE ? 'reviews' : null;
}

function diagnosticSuccessEvidence(
  current: ConceptEvidence,
  outcome: AttemptOutcome,
  recordedAt: string,
  recordedMs: number,
): ConceptEvidence {
  return {
    ...current,
    attemptCount: current.attemptCount + 1,
    lastAttemptAt: recordedAt,
    lastOutcome: outcome,
    stage: LEARNING_MASTERED_STAGE,
    dueAt: isoAt(recordedMs + intervalDaysForStage(LEARNING_MASTERED_STAGE) * LEARNING_DAY_MS),
    needsReexplanation: false,
    masterySource: 'diagnostic',
    diagnosticMastered: true,
    lastDiagnosticOutcome: outcome,
  };
}

function reviewSuccessEvidence(
  current: ConceptEvidence,
  outcome: AttemptOutcome,
  recordedAt: string,
  recordedMs: number,
): ConceptEvidence {
  const stage = Math.min(LEARNING_MAX_STAGE, current.stage + 1);
  return {
    ...current,
    attemptCount: current.attemptCount + 1,
    lastAttemptAt: recordedAt,
    lastOutcome: outcome,
    stage,
    dueAt: isoAt(recordedMs + intervalDaysForStage(stage) * LEARNING_DAY_MS),
    needsReexplanation: false,
    masterySource: masterySourceForCorrect(current.diagnosticMastered, stage),
    diagnosticMastered: current.diagnosticMastered,
  };
}

function nextAttemptEvidence(
  current: ConceptEvidence,
  payload: AttemptRecordedPayload,
  recordedAt: string,
  seq: number,
): ConceptEvidence {
  const recordedMs = timestampMs(
    recordedAt,
    `Learning journal record ${seq} (${ATTEMPT_RECORDED_EVENT_TYPE})`,
  );
  if (payload.mode === 'diagnostic') {
    return payload.outcome === 'correct'
      ? diagnosticSuccessEvidence(current, payload.outcome, recordedAt, recordedMs)
      : failedEvidence(current, payload.outcome, recordedAt, true);
  }
  if (payload.outcome !== 'correct') {
    return failedEvidence(current, payload.outcome, recordedAt, false);
  }
  return reviewSuccessEvidence(current, payload.outcome, recordedAt, recordedMs);
}

function attemptRecordedState(
  state: LearningState,
  payload: AttemptRecordedPayload,
  recordedAt: string,
  seq: number,
): void {
  if (!state.concepts.has(payload.conceptId)) {
    throw new Error(`Learning journal record ${seq} records an attempt for an unknown concept`);
  }
  const current = state.evidence.get(payload.conceptId) ?? initialEvidence();
  state.evidence.set(payload.conceptId, nextAttemptEvidence(current, payload, recordedAt, seq));
}

function samePrerequisiteSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const leftSet = new Set(left);
  return right.every((prerequisite) => leftSet.has(prerequisite));
}

function applyProgramConceptState(
  state: LearningState,
  concept: ProgramConcept,
  recordedAt: string,
  seq: number,
): void {
  const existing = state.concepts.get(concept.id);
  if (existing) {
    const sameContent =
      existing.title === concept.title &&
      existing.description === concept.description &&
      existing.topic === concept.topic;
    const sameFields =
      sameContent && samePrerequisiteSet(existing.prerequisites, concept.prerequisites);
    if (!sameFields) {
      state.concepts.set(concept.id, {
        id: concept.id,
        title: concept.title,
        ...(concept.description !== undefined ? { description: concept.description } : {}),
        topic: concept.topic,
        prerequisites: [...concept.prerequisites],
        createdAt: existing.createdAt,
        updatedAt: recordedAt,
        version: sameContent ? conceptVersionOf(existing) : nextConceptVersion(seq),
      });
    }
    if (!state.evidence.has(concept.id)) state.evidence.set(concept.id, initialEvidence());
    return;
  }
  state.concepts.set(concept.id, {
    id: concept.id,
    title: concept.title,
    ...(concept.description !== undefined ? { description: concept.description } : {}),
    topic: concept.topic,
    prerequisites: [...concept.prerequisites],
    createdAt: recordedAt,
    updatedAt: recordedAt,
    version: nextConceptVersion(seq),
  });
  state.evidence.set(concept.id, initialEvidence());
}

function programAppliedState(
  state: LearningState,
  payload: ProgramAppliedPayload,
  recordedAt: string,
  seq: number,
): void {
  const validation = validateProgramDocument({
    schemaVersion: 1,
    program: payload.program,
    concepts: payload.concepts,
  });
  if (!validation.ok) {
    throw new Error(`Learning journal record ${seq} (${PROGRAM_APPLIED_EVENT_TYPE}) is invalid`);
  }
  const document = validation.document;
  if (programDocumentDigest(document) !== payload.digest) {
    throw new Error(
      `Learning journal record ${seq} (${PROGRAM_APPLIED_EVENT_TYPE}) has a mismatched digest`,
    );
  }
  for (const concept of document.concepts) {
    applyProgramConceptState(state, concept, recordedAt, seq);
  }
}

function applyRecordMutable(state: LearningState, record: LearningJournalRecord): void {
  switch (record.type) {
    case CONCEPT_UPSERTED_EVENT_TYPE:
      upsertConceptState(state, record.payload.concept, record.recordedAt, record.seq);
      return;
    case CONCEPT_PREREQUISITES_SET_EVENT_TYPE:
      prerequisiteSetState(
        state,
        record.payload.conceptId,
        record.payload.prerequisites,
        record.recordedAt,
        record.seq,
      );
      return;
    case CONCEPT_REMOVED_EVENT_TYPE:
      removeConceptState(state, record.payload.conceptId, record.seq);
      return;
    case ATTEMPT_RECORDED_EVENT_TYPE:
      attemptRecordedState(state, record.payload, record.recordedAt, record.seq);
      return;
    case PROGRAM_APPLIED_EVENT_TYPE:
      programAppliedState(state, record.payload, record.recordedAt, record.seq);
      return;
  }
}

/** Returns a new state; the input state is not mutated. */
export function reduceEvent(state: LearningState, record: LearningJournalRecord): LearningState {
  const next = cloneState(state);
  applyRecordMutable(next, record);
  return next;
}

/** Replays records onto a fresh copy of `base` in order. */
export function replayEvents(
  records: Iterable<LearningJournalRecord>,
  base: LearningState = createInitialState(),
): LearningState {
  const state = cloneState(base);
  for (const record of records) applyRecordMutable(state, record);
  return state;
}

function invalidInput(message: string): SyncDomainError {
  return new SyncDomainError({
    code: 'invalid_request',
    message,
    domainCode: LEARNING_DOMAIN_CODES.invalidInput,
  });
}

function conceptMissingError(): SyncDomainError {
  return new SyncDomainError({
    code: 'not_found',
    message: 'Concept does not exist',
    domainCode: LEARNING_DOMAIN_CODES.conceptMissing,
  });
}

function prerequisiteMissingError(): SyncDomainError {
  return new SyncDomainError({
    code: 'not_found',
    message: 'Prerequisite concept does not exist',
    domainCode: LEARNING_DOMAIN_CODES.prerequisiteMissing,
  });
}

function prerequisiteCycleError(message: string): SyncDomainError {
  return new SyncDomainError({
    code: 'conflict',
    message,
    domainCode: LEARNING_DOMAIN_CODES.prerequisiteCycle,
  });
}

function prerequisiteReachesConcept(state: LearningState, start: string, target: string): boolean {
  const stack: string[] = [start];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (current === target) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const concept = state.concepts.get(current);
    if (!concept) continue;
    for (const prerequisite of concept.prerequisites) {
      if (!visited.has(prerequisite)) stack.push(prerequisite);
    }
  }
  return false;
}

function createsPrerequisiteCycle(
  state: LearningState,
  conceptId: string,
  prerequisites: readonly string[],
): boolean {
  return prerequisites.some((prerequisite) =>
    prerequisiteReachesConcept(state, prerequisite, conceptId),
  );
}

function validateUpsertIntent(
  state: LearningState,
  input: Extract<LearningGraphIntent, { kind: 'upsertConcept' }>['concept'],
): LearningJournalEvent {
  if (!state.concepts.has(input.id) && state.concepts.size >= LEARNING_CONCEPTS_MAX_COUNT) {
    throw new SyncDomainError({
      code: 'rejected',
      message: 'Concept limit reached',
      domainCode: LEARNING_DOMAIN_CODES.conceptsLimit,
    });
  }
  const concept: LearningConcept = {
    id: input.id,
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    topic: input.topic ?? LEARNING_DEFAULT_TOPIC,
  };
  const payload: ConceptUpsertedPayload = { concept };
  const event: ConceptUpsertedEvent = { type: CONCEPT_UPSERTED_EVENT_TYPE, payload };
  return event;
}

function validatePrerequisitesIntent(
  state: LearningState,
  conceptId: string,
  prerequisites: readonly string[],
): LearningJournalEvent {
  if (!state.concepts.has(conceptId)) throw conceptMissingError();
  for (const prerequisite of prerequisites) {
    if (!state.concepts.has(prerequisite)) throw prerequisiteMissingError();
  }
  if (prerequisites.includes(conceptId)) {
    throw prerequisiteCycleError('Concept cannot be its own prerequisite');
  }
  if (createsPrerequisiteCycle(state, conceptId, prerequisites)) {
    throw prerequisiteCycleError('Prerequisite update would create a cycle');
  }
  return {
    type: CONCEPT_PREREQUISITES_SET_EVENT_TYPE,
    payload: { conceptId, prerequisites: [...prerequisites] },
  };
}

function validateRemoveIntent(state: LearningState, conceptId: string): LearningJournalEvent {
  if (!state.concepts.has(conceptId)) throw conceptMissingError();
  for (const concept of state.concepts.values()) {
    if (concept.id !== conceptId && concept.prerequisites.includes(conceptId)) {
      throw new SyncDomainError({
        code: 'conflict',
        message: 'Concept is a prerequisite of another concept',
        domainCode: LEARNING_DOMAIN_CODES.hasDependents,
      });
    }
  }
  return { type: CONCEPT_REMOVED_EVENT_TYPE, payload: { conceptId } };
}

export function validateGraphIntent(state: LearningState, intent: unknown): LearningJournalEvent {
  const parsed = LearningGraphIntentSchema.safeParse(intent);
  if (!parsed.success) throw invalidInput('Invalid learning graph intent');
  const value: LearningGraphIntent = parsed.data;
  switch (value.kind) {
    case 'upsertConcept':
      return validateUpsertIntent(state, value.concept);
    case 'setPrerequisites':
      return validatePrerequisitesIntent(state, value.conceptId, value.prerequisites);
    case 'removeConcept':
      return validateRemoveIntent(state, value.conceptId);
  }
}

export function validateAttemptIntent(state: LearningState, intent: unknown): AttemptInput {
  if (
    isPlainRecord(intent) &&
    isPlainRecord(intent.attempt) &&
    Object.prototype.hasOwnProperty.call(intent.attempt, 'exercise')
  ) {
    throw invalidInput('Exercise evidence requires a study step confirmation');
  }
  const parsed = LearningAttemptsIntentSchema.safeParse(intent);
  if (!parsed.success) throw invalidInput('Invalid learning attempt intent');
  const attempt = parsed.data.attempt;
  if (!state.concepts.has(attempt.conceptId)) throw conceptMissingError();
  return attempt;
}

function programDiagnosticError(diagnostic: ProgramDiagnostic): SyncDomainError {
  const details = {
    diagnostic: diagnostic.code,
    path: diagnostic.path,
    ...(diagnostic.conceptId !== undefined ? { conceptId: diagnostic.conceptId } : {}),
  };
  switch (diagnostic.code) {
    case PROGRAM_DIAGNOSTIC_CODES.prerequisiteCycle:
    case PROGRAM_DIAGNOSTIC_CODES.selfPrerequisite:
      return new SyncDomainError({
        code: 'conflict',
        message: diagnostic.message,
        domainCode: LEARNING_DOMAIN_CODES.prerequisiteCycle,
        details,
      });
    case PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite:
      return new SyncDomainError({
        code: 'not_found',
        message: diagnostic.message,
        domainCode: LEARNING_DOMAIN_CODES.prerequisiteMissing,
        details,
      });
    case PROGRAM_DIAGNOSTIC_CODES.tooManyConcepts:
      return new SyncDomainError({
        code: 'rejected',
        message: diagnostic.message,
        domainCode: LEARNING_DOMAIN_CODES.conceptsLimit,
        details,
      });
    default:
      return new SyncDomainError({
        code: 'invalid_request',
        message: diagnostic.message,
        domainCode: LEARNING_DOMAIN_CODES.invalidProgram,
        details,
      });
  }
}

export function buildProgramAppliedEvent(document: {
  program: string;
  concepts: readonly ProgramConcept[];
}): ProgramAppliedEvent {
  const concepts = document.concepts.map((concept) => ({
    id: concept.id,
    title: concept.title,
    ...(concept.description !== undefined ? { description: concept.description } : {}),
    topic: concept.topic,
    prerequisites: [...concept.prerequisites],
  }));
  const payload: ProgramAppliedPayload = {
    program: document.program,
    digest: programDocumentDigest({
      schemaVersion: 1,
      program: document.program,
      concepts,
    }),
    concepts,
  };
  return { type: PROGRAM_APPLIED_EVENT_TYPE, payload };
}

/**
 * Fingerprint of the graph state a reviewed program apply depends on: the normalized document,
 * whether applying it still fits the graph limit, and the current state of every listed concept.
 * Unlisted edits and count changes do not drift the review unless they cross the graph limit.
 */
export function programReviewFingerprintForState(
  state: LearningState,
  document: ProgramDocument,
): string {
  const ids = document.concepts.map((concept) => concept.id).sort(compareStrings);
  const existing = ids.map((id) => {
    const concept = state.concepts.get(id);
    if (concept === undefined) return null;
    return {
      id,
      title: concept.title,
      description: concept.description ?? null,
      topic: concept.topic,
      prerequisites: [...new Set(concept.prerequisites)].sort(compareStrings),
    };
  });
  let newConcepts = 0;
  for (const id of ids) {
    if (!state.concepts.has(id)) newConcepts += 1;
  }
  const overLimit = state.concepts.size + newConcepts > LEARNING_CONCEPTS_MAX_COUNT;
  return sha256Hex(
    JSON.stringify({
      document: programDocumentDigest(document),
      overLimit,
      existing,
    }),
  );
}

export function validateProgramIntent(state: LearningState, intent: unknown): LearningJournalEvent {
  if (!isPlainRecord(intent) || intent.kind !== 'applyProgram' || !('document' in intent)) {
    throw invalidInput('Invalid learning program intent');
  }
  const result = validateProgramDocument(intent.document);
  if (!result.ok) {
    const first = result.errors[0];
    if (!first) throw invalidInput('Invalid learning program intent');
    throw programDiagnosticError(first);
  }
  const document = result.document;
  let newConcepts = 0;
  for (const concept of document.concepts) {
    if (!state.concepts.has(concept.id)) newConcepts += 1;
  }
  if (state.concepts.size + newConcepts > LEARNING_CONCEPTS_MAX_COUNT) {
    throw new SyncDomainError({
      code: 'rejected',
      message: 'Concept limit reached',
      domainCode: LEARNING_DOMAIN_CODES.conceptsLimit,
    });
  }
  return buildProgramAppliedEvent(document);
}

export interface StudyAttemptBinding {
  stepId: string;
  stepRevision: number;
  conceptVersion: string;
}

export function buildAttemptRecordedPayload(
  attempt: AttemptInput & { exercise?: ExerciseEvidence },
  attemptId: string,
  step?: StudyAttemptBinding,
): AttemptRecordedPayload {
  if (!AttemptIdSchema.safeParse(attemptId).success) {
    throw new Error('Generated attempt identifier is invalid');
  }
  if (
    attempt.exercise !== undefined &&
    !ExerciseEvidenceSchema.safeParse(attempt.exercise).success
  ) {
    throw new Error('Generated exercise evidence is invalid');
  }
  return {
    attemptId,
    conceptId: attempt.conceptId,
    mode: attempt.mode,
    outcome: attempt.outcome,
    ...(attempt.sessionId !== undefined ? { sessionId: attempt.sessionId } : {}),
    ...(attempt.selfExplanation !== undefined ? { selfExplanation: attempt.selfExplanation } : {}),
    ...(attempt.answeredAt !== undefined ? { answeredAt: attempt.answeredAt } : {}),
    ...(step !== undefined
      ? {
          stepId: step.stepId,
          stepRevision: step.stepRevision,
          conceptVersion: step.conceptVersion,
        }
      : {}),
    ...(attempt.exercise !== undefined
      ? {
          exercise: {
            questionId: attempt.exercise.questionId,
            questionRevision: attempt.exercise.questionRevision,
            format: attempt.exercise.format,
            assistance: attempt.exercise.assistance,
          },
        }
      : {}),
  };
}

export function buildAttemptRecordedEvent(
  attempt: AttemptInput & { exercise?: ExerciseEvidence },
  attemptId: string,
  step?: StudyAttemptBinding,
): AttemptRecordedEvent {
  return {
    type: ATTEMPT_RECORDED_EVENT_TYPE,
    payload: buildAttemptRecordedPayload(attempt, attemptId, step),
  };
}

function masteryOfConcept(state: LearningState, conceptId: string): MasteryState {
  const evidence = state.evidence.get(conceptId);
  return evidence ? masteryForEvidence(evidence) : 'unseen';
}

function unmetPrerequisitesFor(state: LearningState, concept: LearningConceptState): string[] {
  const unmet: string[] = [];
  for (const prerequisite of concept.prerequisites) {
    if (masteryOfConcept(state, prerequisite) !== 'mastered') unmet.push(prerequisite);
  }
  return unmet;
}

function deriveConceptViewFrom(
  state: LearningState,
  concept: LearningConceptState,
): LearningConceptView {
  const evidence = state.evidence.get(concept.id) ?? initialEvidence();
  const unmetPrerequisites = unmetPrerequisitesFor(state, concept);
  return {
    id: concept.id,
    title: concept.title,
    ...(concept.description !== undefined ? { description: concept.description } : {}),
    topic: concept.topic,
    prerequisites: [...concept.prerequisites],
    mastery: masteryForEvidence(evidence),
    masterySource: evidence.masterySource,
    stage: evidence.stage,
    intervalDays: intervalDaysForStage(evidence.stage),
    dueAt: evidence.dueAt,
    needsReexplanation: evidence.needsReexplanation,
    attemptCount: evidence.attemptCount,
    lastAttemptAt: evidence.lastAttemptAt,
    lastOutcome: evidence.lastOutcome,
    unlocked: unmetPrerequisites.length === 0,
    unmetPrerequisites,
  };
}

export function deriveConceptView(
  state: LearningState,
  conceptId: string,
): LearningConceptView | null {
  const concept = state.concepts.get(conceptId);
  return concept ? deriveConceptViewFrom(state, concept) : null;
}

export function deriveConceptViews(state: LearningState): LearningConceptView[] {
  return Array.from(state.concepts.values())
    .sort((left, right) => compareStrings(left.id, right.id))
    .map((concept) => deriveConceptViewFrom(state, concept));
}

interface PlannedEntry {
  conceptId: string;
  title: string;
  topic: string;
  reason: LearningPlanItem['reason'];
  mastery: MasteryState;
  dueAt: string | null;
  dueAtMs: number | null;
  unmetPrerequisites: string[];
}

function compareDueEntries(left: PlannedEntry, right: PlannedEntry): number {
  if (left.dueAtMs !== right.dueAtMs) {
    if (left.dueAtMs === null) return 1;
    if (right.dueAtMs === null) return -1;
    return left.dueAtMs - right.dueAtMs;
  }
  return compareStrings(left.conceptId, right.conceptId);
}

function groupByTopic(entries: readonly PlannedEntry[]): PlannedEntry[][] {
  const byTopic = new Map<string, PlannedEntry[]>();
  for (const entry of entries) {
    const group = byTopic.get(entry.topic);
    if (group) group.push(entry);
    else byTopic.set(entry.topic, [entry]);
  }
  const topics = Array.from(byTopic.keys()).sort(compareStrings);
  const groups: PlannedEntry[][] = [];
  for (const topic of topics) {
    const group = byTopic.get(topic);
    if (!group) continue;
    group.sort(compareDueEntries);
    groups.push(group);
  }
  return groups;
}

function interleaveTopics(entries: readonly PlannedEntry[]): PlannedEntry[] {
  if (entries.length === 0) return [];
  const groups = groupByTopic(entries);
  const cursors = new Array<number>(groups.length).fill(0);
  const result: PlannedEntry[] = [];
  let remaining = entries.length;
  while (remaining > 0) {
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (!group) continue;
      const cursor = cursors[index] ?? 0;
      const entry = group[cursor];
      if (!entry) continue;
      cursors[index] = cursor + 1;
      result.push(entry);
      remaining -= 1;
    }
  }
  return result;
}

function planEntryForConcept(
  state: LearningState,
  concept: LearningConceptState,
  now: number,
): PlannedEntry | null {
  const evidence = state.evidence.get(concept.id) ?? initialEvidence();
  const view = deriveConceptViewFrom(state, concept);
  const dueAtMs =
    evidence.dueAt === null
      ? null
      : timestampMs(evidence.dueAt, `Concept ${concept.id} due timestamp`);
  if (evidence.needsReexplanation && dueAtMs !== null && dueAtMs <= now) {
    return {
      conceptId: concept.id,
      title: concept.title,
      topic: concept.topic,
      reason: 'relearn',
      mastery: view.mastery,
      dueAt: evidence.dueAt,
      dueAtMs,
      unmetPrerequisites: view.unmetPrerequisites,
    };
  }
  if (
    evidence.attemptCount > 0 &&
    !evidence.needsReexplanation &&
    dueAtMs !== null &&
    dueAtMs <= now &&
    view.mastery !== 'unseen'
  ) {
    return {
      conceptId: concept.id,
      title: concept.title,
      topic: concept.topic,
      reason: 'review',
      mastery: view.mastery,
      dueAt: evidence.dueAt,
      dueAtMs,
      unmetPrerequisites: [],
    };
  }
  if (
    evidence.attemptCount === 0 &&
    view.unlocked &&
    view.mastery === 'unseen' &&
    dueAtMs === null
  ) {
    return {
      conceptId: concept.id,
      title: concept.title,
      topic: concept.topic,
      reason: 'new',
      mastery: view.mastery,
      dueAt: evidence.dueAt,
      dueAtMs,
      unmetPrerequisites: [],
    };
  }
  return null;
}

/** Unbounded single-concept scheduler eligibility; independent of plan bounds and exclusions. */
export function isConceptEligible(state: LearningState, conceptId: string, now: number): boolean {
  if (!Number.isFinite(now)) throw new RangeError('Eligibility clock must be a finite timestamp');
  const concept = state.concepts.get(conceptId);
  return concept !== undefined && planEntryForConcept(state, concept, now) !== null;
}

function collectPlanEntries(state: LearningState, now: number): PlannedEntry[] {
  const relearn: PlannedEntry[] = [];
  const review: PlannedEntry[] = [];
  const fresh: PlannedEntry[] = [];

  for (const concept of state.concepts.values()) {
    const entry = planEntryForConcept(state, concept, now);
    if (entry === null) continue;
    if (entry.reason === 'relearn') relearn.push(entry);
    else if (entry.reason === 'review') review.push(entry);
    else fresh.push(entry);
  }

  return [...interleaveTopics(relearn), ...interleaveTopics(review), ...interleaveTopics(fresh)];
}

export interface StudyPlanFilter {
  /** Keep only due reviews; relearn, new and other reasons are excluded. */
  reviewOnly?: boolean;
  /** Exact topics to exclude before the plan bound is applied. */
  excludeTopics?: readonly string[];
}

export function computeStudyPlan(
  state: LearningState,
  now: number,
  limit: number = LEARNING_PLAN_DEFAULT_LIMIT,
  filter: StudyPlanFilter = {},
): LearningPlanResult {
  if (!Number.isFinite(now)) throw new RangeError('Plan clock must be a finite timestamp');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LEARNING_PLAN_MAX_LIMIT) {
    throw new RangeError(`Plan limit must be an integer between 1 and ${LEARNING_PLAN_MAX_LIMIT}`);
  }
  let ordered = collectPlanEntries(state, now);
  if (filter.reviewOnly === true) {
    ordered = ordered.filter((entry) => entry.reason === 'review');
  }
  if (filter.excludeTopics !== undefined && filter.excludeTopics.length > 0) {
    const excluded = new Set(filter.excludeTopics);
    ordered = ordered.filter((entry) => !excluded.has(entry.topic));
  }
  const totalEligible = ordered.length;
  const selected = ordered.slice(0, limit);
  const items: LearningPlanItem[] = selected.map((entry, index) => ({
    position: index + 1,
    conceptId: entry.conceptId,
    title: entry.title,
    topic: entry.topic,
    reason: entry.reason,
    mastery: entry.mastery,
    dueAt: entry.dueAt,
    unmetPrerequisites: entry.unmetPrerequisites,
  }));
  return {
    items,
    meta: {
      generatedAt: isoAt(now),
      limit,
      totalEligible,
      remaining: Math.max(0, totalEligible - items.length),
    },
  };
}

export function computePlan(
  state: LearningState,
  now: number,
  limit: number = LEARNING_PLAN_DEFAULT_LIMIT,
): LearningPlanResult {
  return computeStudyPlan(state, now, limit);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isNonBlankBounded(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim().length > 0
  );
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return isNonBlankBounded(value, maxLength) && !hasControlCharacter(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength;
}

function isTimestamp(value: unknown): value is string {
  return (
    isNonBlankBounded(value, LEARNING_TIMESTAMP_MAX_LENGTH) && Number.isFinite(Date.parse(value))
  );
}

function isAttemptOutcome(value: unknown): value is AttemptOutcome {
  return typeof value === 'string' && (ATTEMPT_OUTCOMES as readonly string[]).includes(value);
}

function isMasterySource(value: unknown): value is MasterySource {
  return typeof value === 'string' && (MASTERY_SOURCES as readonly string[]).includes(value);
}

function parseEvidence(raw: unknown): ConceptEvidence | null {
  if (!isPlainRecord(raw)) return null;
  const {
    attemptCount,
    lastAttemptAt,
    lastOutcome,
    stage,
    dueAt,
    needsReexplanation,
    masterySource,
    diagnosticMastered,
    lastDiagnosticOutcome,
  } = raw;
  if (typeof attemptCount !== 'number' || !Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    return null;
  }
  if (lastAttemptAt !== null && !isTimestamp(lastAttemptAt)) return null;
  if (lastOutcome !== null && !isAttemptOutcome(lastOutcome)) return null;
  if (
    typeof stage !== 'number' ||
    !Number.isSafeInteger(stage) ||
    stage < 0 ||
    stage > LEARNING_MAX_STAGE
  ) {
    return null;
  }
  if (dueAt !== null && !isTimestamp(dueAt)) return null;
  if (typeof needsReexplanation !== 'boolean') return null;
  if (masterySource !== null && !isMasterySource(masterySource)) return null;
  if (typeof diagnosticMastered !== 'boolean') return null;
  if (lastDiagnosticOutcome !== null && !isAttemptOutcome(lastDiagnosticOutcome)) return null;
  return {
    attemptCount,
    lastAttemptAt,
    lastOutcome,
    stage,
    dueAt,
    needsReexplanation,
    masterySource,
    diagnosticMastered,
    lastDiagnosticOutcome,
  };
}

function parsePrerequisites(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > LEARNING_PREREQUISITES_MAX_COUNT) return null;
  const seen = new Set<string>();
  const prerequisites: string[] = [];
  for (const value of raw) {
    if (!isIdentifier(value, LEARNING_CONCEPT_ID_MAX_LENGTH)) return null;
    if (seen.has(value)) return null;
    seen.add(value);
    prerequisites.push(value);
  }
  return prerequisites;
}

function visitPrerequisiteGraph(
  id: string,
  byId: ReadonlyMap<string, SerializedConceptState>,
  visiting: Set<string>,
  done: Set<string>,
): boolean {
  if (done.has(id)) return false;
  if (visiting.has(id)) return true;
  const concept = byId.get(id);
  if (!concept) return true;
  visiting.add(id);
  for (const prerequisite of concept.prerequisites) {
    if (visitPrerequisiteGraph(prerequisite, byId, visiting, done)) return true;
  }
  visiting.delete(id);
  done.add(id);
  return false;
}

function hasPrerequisiteCycle(concepts: readonly SerializedConceptState[]): boolean {
  const byId = new Map<string, SerializedConceptState>();
  for (const concept of concepts) byId.set(concept.id, concept);
  const visiting = new Set<string>();
  const done = new Set<string>();
  for (const id of byId.keys()) {
    if (visitPrerequisiteGraph(id, byId, visiting, done)) return true;
  }
  return false;
}

function parseSerializedConcept(
  entry: unknown,
  seen: ReadonlySet<string>,
): SerializedConceptState | null {
  if (!isPlainRecord(entry)) return null;
  const { id, title, description, topic, prerequisites, createdAt, updatedAt, version, evidence } =
    entry;
  if (!isIdentifier(id, LEARNING_CONCEPT_ID_MAX_LENGTH)) return null;
  if (seen.has(id)) return null;
  if (!isNonBlankBounded(title, LEARNING_CONCEPT_TITLE_MAX_LENGTH)) return null;
  if (
    description !== undefined &&
    !isBoundedString(description, LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH)
  ) {
    return null;
  }
  if (!isNonBlankBounded(topic, LEARNING_CONCEPT_TOPIC_MAX_LENGTH)) return null;
  const parsedPrerequisites = parsePrerequisites(prerequisites);
  if (parsedPrerequisites === null) return null;
  if (!isTimestamp(createdAt)) return null;
  if (!isTimestamp(updatedAt)) return null;
  if (version !== undefined && !isIdentifier(version, LEARNING_CONCEPT_VERSION_MAX_LENGTH)) {
    return null;
  }
  const parsedEvidence = parseEvidence(evidence);
  if (parsedEvidence === null) return null;
  return {
    id,
    title,
    ...(description !== undefined ? { description } : {}),
    topic,
    prerequisites: parsedPrerequisites,
    createdAt,
    updatedAt,
    ...(version !== undefined ? { version } : {}),
    evidence: parsedEvidence,
  };
}

function prerequisitesExistAndAreAcyclic(
  concepts: readonly SerializedConceptState[],
  seen: ReadonlySet<string>,
): boolean {
  for (const concept of concepts) {
    for (const prerequisite of concept.prerequisites) {
      if (prerequisite === concept.id) return false;
      if (!seen.has(prerequisite)) return false;
    }
  }
  return !hasPrerequisiteCycle(concepts);
}

/** Validates and normalizes a serialized derived state or returns null when malformed. */
export function parseSerializedLearningState(raw: unknown): SerializedLearningState | null {
  if (!isPlainRecord(raw)) return null;
  if (!Array.isArray(raw.concepts)) return null;
  if (raw.concepts.length > LEARNING_CONCEPTS_MAX_COUNT) return null;
  const seen = new Set<string>();
  const concepts: SerializedConceptState[] = [];
  for (const entry of raw.concepts) {
    const concept = parseSerializedConcept(entry, seen);
    if (concept === null) return null;
    concepts.push(concept);
    seen.add(concept.id);
  }
  if (!prerequisitesExistAndAreAcyclic(concepts, seen)) return null;
  return { concepts };
}

export function restoreState(serialized: SerializedLearningState): LearningState {
  const state = createInitialState();
  for (const concept of serialized.concepts) {
    state.concepts.set(concept.id, {
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: [...concept.prerequisites],
      createdAt: concept.createdAt,
      updatedAt: concept.updatedAt,
      version: concept.version ?? legacyConceptVersion(concept.createdAt),
    });
    state.evidence.set(concept.id, { ...concept.evidence });
  }
  return state;
}

export function serializeState(state: LearningState): SerializedLearningState {
  const concepts: SerializedConceptState[] = Array.from(state.concepts.values())
    .sort((left, right) => compareStrings(left.id, right.id))
    .map((concept) => ({
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: [...concept.prerequisites],
      createdAt: concept.createdAt,
      updatedAt: concept.updatedAt,
      version: conceptVersionOf(concept),
      evidence: { ...(state.evidence.get(concept.id) ?? initialEvidence()) },
    }));
  return { concepts };
}
