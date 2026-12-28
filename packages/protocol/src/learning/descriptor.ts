// Zero-Zod learning contract. Thin clients, CLI commands and the daemon journal/model import
// this module at startup, so it must never import zod or any other runtime module. Wire schemas
// live in ./schemas.ts.

import type { ProgramConcept, ProgramDocumentInput } from '@ophinion/program';
import type {
  SyncCollectionDelta,
  SyncCollectionDescriptor,
  SyncCollectionSnapshot,
} from '../sync/descriptor.js';
import type { SyncTransactionDescriptor } from '../sync/transaction.js';

export const LEARNING_SCHEMA_VERSION = 1 as const;

export const CONCEPT_UPSERTED_EVENT_TYPE = 'concept.upserted';
export const CONCEPT_PREREQUISITES_SET_EVENT_TYPE = 'concept.prerequisites_set';
export const CONCEPT_REMOVED_EVENT_TYPE = 'concept.removed';
export const ATTEMPT_RECORDED_EVENT_TYPE = 'attempt.recorded';
export const PROGRAM_APPLIED_EVENT_TYPE = 'program.applied';

/** Published learning journal event types. Tuple order is part of the contract. */
export const LEARNING_EVENT_TYPES = [
  CONCEPT_UPSERTED_EVENT_TYPE,
  CONCEPT_PREREQUISITES_SET_EVENT_TYPE,
  CONCEPT_REMOVED_EVENT_TYPE,
  ATTEMPT_RECORDED_EVENT_TYPE,
  PROGRAM_APPLIED_EVENT_TYPE,
] as const;

export type LearningEventType = (typeof LEARNING_EVENT_TYPES)[number];

export const LEARNING_CONCEPT_ID_MAX_LENGTH = 128;
export const LEARNING_CONCEPT_TITLE_MAX_LENGTH = 256;
export const LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH = 4096;
export const LEARNING_CONCEPT_TOPIC_MAX_LENGTH = 64;
export const LEARNING_DEFAULT_TOPIC = 'general';
export const LEARNING_PREREQUISITES_MAX_COUNT = 128;
export const LEARNING_CONCEPTS_MAX_COUNT = 1024;
export const LEARNING_ATTEMPT_ID_MAX_LENGTH = 128;
export const LEARNING_SESSION_ID_MAX_LENGTH = 128;
export const LEARNING_STUDY_STEP_ID_MAX_LENGTH = 128;
export const LEARNING_QUESTION_ID_MAX_LENGTH = 128;
export const LEARNING_CONCEPT_VERSION_MAX_LENGTH = 128;
export const LEARNING_SELF_EXPLANATION_MAX_LENGTH = 4096;
export const LEARNING_TIMESTAMP_MAX_LENGTH = 64;
export const LEARNING_PLAN_DEFAULT_LIMIT = 20;
export const LEARNING_PLAN_MAX_LIMIT = 100;
export const LEARNING_SYNC_KEY = 'main';

/** Interval ladder in days, indexed by mastery stage. */
export const LEARNING_INTERVAL_DAYS = [0, 1, 3, 7, 21, 60] as const;
export const LEARNING_MAX_STAGE = 5;
export const LEARNING_MASTERED_STAGE = 4;
export const LEARNING_MAX_INTERVAL_DAYS = LEARNING_INTERVAL_DAYS[LEARNING_MAX_STAGE];
export const LEARNING_DAY_MS = 86_400_000;

export const MASTERY_STATES = ['unseen', 'learning', 'reviewing', 'mastered'] as const;
export type MasteryState = (typeof MASTERY_STATES)[number];

export const ATTEMPT_MODES = ['diagnostic', 'recall', 'explain', 'code_reading'] as const;
export type AttemptMode = (typeof ATTEMPT_MODES)[number];

export const EXERCISE_FORMATS = ['answer', 'choice', 'multiChoice', 'ordering'] as const;
export type ExerciseFormat = (typeof EXERCISE_FORMATS)[number];

export const EXERCISE_ASSISTANCE_LEVELS = ['none', 'hint', 'scaffold', 'revealed'] as const;
export type ExerciseAssistance = (typeof EXERCISE_ASSISTANCE_LEVELS)[number];

/** Pinned exercise provenance carried only on confirmed study attempts. */
export interface ExerciseEvidence {
  questionId: string;
  questionRevision: number;
  format: ExerciseFormat;
  assistance: ExerciseAssistance;
}

export const ATTEMPT_OUTCOMES = ['correct', 'partial', 'incorrect'] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

export const PLAN_REASONS = ['relearn', 'review', 'new'] as const;
export type PlanReason = (typeof PLAN_REASONS)[number];

export const MASTERY_SOURCES = ['diagnostic', 'reviews'] as const;
export type MasterySource = (typeof MASTERY_SOURCES)[number];

/** Empty args: learning slices have one partition keyed by `main`. */
export type LearningSyncArgs = Record<never, never>;

// ---------------------------------------------------------------------------
// Concepts, intents and attempts
// ---------------------------------------------------------------------------

/** Concept fields stored in the journal (topic already defaulted). */
export interface LearningConcept {
  id: string;
  title: string;
  description?: string;
  topic: string;
}

/** Concept fields accepted from a client; omitted topic defaults to `general`. */
export interface ConceptInput {
  id: string;
  title: string;
  description?: string;
  topic?: string;
}

export interface UpsertConceptIntent {
  kind: 'upsertConcept';
  concept: ConceptInput;
}

export interface SetPrerequisitesIntent {
  kind: 'setPrerequisites';
  conceptId: string;
  prerequisites: string[];
}

export interface RemoveConceptIntent {
  kind: 'removeConcept';
  conceptId: string;
}

export type LearningGraphIntent =
  UpsertConceptIntent | SetPrerequisitesIntent | RemoveConceptIntent;

export interface AttemptInput {
  conceptId: string;
  mode: AttemptMode;
  outcome: AttemptOutcome;
  sessionId?: string;
  selfExplanation?: string;
  answeredAt?: string;
}

export interface RecordAttemptIntent {
  kind: 'recordAttempt';
  attempt: AttemptInput;
}

export type LearningAttemptsIntent = RecordAttemptIntent;

export interface ApplyProgramIntent {
  kind: 'applyProgram';
  document: ProgramDocumentInput;
}

export type LearningProgramIntent = ApplyProgramIntent;

// ---------------------------------------------------------------------------
// Journal contracts
// ---------------------------------------------------------------------------

export interface ConceptUpsertedPayload {
  concept: LearningConcept;
}

export interface ConceptPrerequisitesSetPayload {
  conceptId: string;
  prerequisites: string[];
}

export interface ConceptRemovedPayload {
  conceptId: string;
}

/** Daemon-generated `attemptId`; `recordedAt` is carried by the journal record. */
export interface AttemptRecordedPayload {
  attemptId: string;
  conceptId: string;
  mode: AttemptMode;
  outcome: AttemptOutcome;
  sessionId?: string;
  selfExplanation?: string;
  answeredAt?: string;
  /** Durable learning-step identity when this attempt confirms a step; all three appear together. */
  stepId?: string;
  stepRevision?: number;
  conceptVersion?: string;
  /** Optional exercise provenance supplied only through internal step confirmation. */
  exercise?: ExerciseEvidence;
}

export interface ConceptUpsertedEvent {
  type: typeof CONCEPT_UPSERTED_EVENT_TYPE;
  payload: ConceptUpsertedPayload;
}

export interface ConceptPrerequisitesSetEvent {
  type: typeof CONCEPT_PREREQUISITES_SET_EVENT_TYPE;
  payload: ConceptPrerequisitesSetPayload;
}

export interface ConceptRemovedEvent {
  type: typeof CONCEPT_REMOVED_EVENT_TYPE;
  payload: ConceptRemovedPayload;
}

export interface AttemptRecordedEvent {
  type: typeof ATTEMPT_RECORDED_EVENT_TYPE;
  payload: AttemptRecordedPayload;
}

/** Canonical program representation stored in the journal; provenance timestamp is on the record. */
export interface ProgramAppliedPayload {
  program: string;
  digest: string;
  concepts: ProgramConcept[];
}

export interface ProgramAppliedEvent {
  type: typeof PROGRAM_APPLIED_EVENT_TYPE;
  payload: ProgramAppliedPayload;
}

export type LearningJournalEvent =
  | ConceptUpsertedEvent
  | ConceptPrerequisitesSetEvent
  | ConceptRemovedEvent
  | AttemptRecordedEvent
  | ProgramAppliedEvent;

export type LearningJournalRecord = LearningJournalEvent & {
  schemaVersion: typeof LEARNING_SCHEMA_VERSION;
  seq: number;
  recordedAt: string;
};

// ---------------------------------------------------------------------------
// Derived views and plan
// ---------------------------------------------------------------------------

export interface LearningConceptView {
  id: string;
  title: string;
  description?: string;
  topic: string;
  prerequisites: string[];
  mastery: MasteryState;
  masterySource: MasterySource | null;
  stage: number;
  intervalDays: number;
  dueAt: string | null;
  needsReexplanation: boolean;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastOutcome: AttemptOutcome | null;
  unlocked: boolean;
  unmetPrerequisites: string[];
}

export interface LearningGraphMeta {
  total: number;
}

export interface LearningPlanItem {
  position: number;
  conceptId: string;
  title: string;
  topic: string;
  reason: PlanReason;
  mastery: MasteryState;
  dueAt: string | null;
  unmetPrerequisites: string[];
}

export interface LearningPlanMeta {
  generatedAt: string;
  limit: number;
  totalEligible: number;
  remaining: number;
}

export type LearningGraphSnapshot = SyncCollectionSnapshot<LearningConceptView, LearningGraphMeta>;
export type LearningGraphDelta = SyncCollectionDelta<LearningConceptView, LearningGraphMeta>;
export type LearningPlanSnapshot = SyncCollectionSnapshot<LearningPlanItem, LearningPlanMeta>;
export type LearningPlanDelta = SyncCollectionDelta<LearningPlanItem, LearningPlanMeta>;

// ---------------------------------------------------------------------------
// Sync resources and transactions
// ---------------------------------------------------------------------------

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export const learningGraph: SyncCollectionDescriptor<
  'learning.graph',
  LearningSyncArgs,
  LearningConceptView,
  LearningGraphMeta
> = {
  kind: 'collection',
  prefix: 'learning.graph',
  requestType: 'learning.graph.sync.request',
  responseType: 'learning.graph.sync.response',
  updateType: 'learning.graph.update',
  key: () => LEARNING_SYNC_KEY,
  itemId: (item) => item.id,
  compare: (left, right) => compareStrings(left.id, right.id),
};

export const learningPlan: SyncCollectionDescriptor<
  'learning.plan',
  LearningSyncArgs,
  LearningPlanItem,
  LearningPlanMeta
> = {
  kind: 'collection',
  prefix: 'learning.plan',
  requestType: 'learning.plan.sync.request',
  responseType: 'learning.plan.sync.response',
  updateType: 'learning.plan.update',
  key: () => LEARNING_SYNC_KEY,
  itemId: (item) => item.conceptId,
  compare: (left, right) => {
    if (left.position !== right.position) return left.position - right.position;
    return compareStrings(left.conceptId, right.conceptId);
  },
};

export const learningGraphTransaction: SyncTransactionDescriptor<
  'learning.graph',
  LearningSyncArgs,
  LearningGraphIntent
> = {
  prefix: 'learning.graph',
  requestType: 'learning.graph.transaction.request',
  responseType: 'learning.graph.transaction.response',
  key: () => LEARNING_SYNC_KEY,
};

export const learningAttemptsTransaction: SyncTransactionDescriptor<
  'learning.attempts',
  LearningSyncArgs,
  LearningAttemptsIntent
> = {
  prefix: 'learning.attempts',
  requestType: 'learning.attempts.transaction.request',
  responseType: 'learning.attempts.transaction.response',
  key: () => LEARNING_SYNC_KEY,
};

export const learningProgramTransaction: SyncTransactionDescriptor<
  'learning.program',
  LearningSyncArgs,
  LearningProgramIntent
> = {
  prefix: 'learning.program',
  requestType: 'learning.program.transaction.request',
  responseType: 'learning.program.transaction.response',
  key: () => LEARNING_SYNC_KEY,
};

export const learningSyncResources = {
  resources: {
    graph: learningGraph,
    plan: learningPlan,
  },
  transactions: {
    graph: learningGraphTransaction,
    attempts: learningAttemptsTransaction,
    program: learningProgramTransaction,
  },
} as const;
