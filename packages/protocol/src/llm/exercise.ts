// Zero-Zod exercise contract. Clients, plugin hosts and the daemon import this module at
// startup, so it must never import zod or any other runtime module. Wire schemas live in
// ./schemas.ts.

import type { LearningDocument } from './learning-document.js';
import type { ChatSessionSummary, StudyStep } from './descriptor.js';
import type { ExerciseAssistance, ExerciseFormat } from '../learning/descriptor.js';

// Shared exercise provenance types are owned by the learning contract so that confirmed
// attempts, study steps and exercise deliveries agree on one enumeration.
export type {
  ExerciseAssistance,
  ExerciseEvidence,
  ExerciseFormat,
} from '../learning/descriptor.js';
export { EXERCISE_ASSISTANCE_LEVELS, EXERCISE_FORMATS } from '../learning/descriptor.js';

export const EXERCISE_MODES = ['recall', 'diagnostic', 'explain', 'code_reading'] as const;
export type ExerciseMode = (typeof EXERCISE_MODES)[number];

export const EXERCISE_ORIGINS = ['manual', 'sourced', 'generated'] as const;
export type ExerciseOrigin = (typeof EXERCISE_ORIGINS)[number];

export const EXERCISE_STATUSES = [
  'approved',
  'candidate',
  'private',
  'disputed',
  'retired',
  'stale',
] as const;
export type ExerciseStatus = (typeof EXERCISE_STATUSES)[number];

export const EXERCISE_VERDICTS = ['correct', 'incorrect', 'pending', 'unavailable'] as const;
export type ExerciseVerdict = (typeof EXERCISE_VERDICTS)[number];

export const EXERCISE_RATINGS = ['correct', 'partial', 'incorrect'] as const;
export type ExerciseRating = (typeof EXERCISE_RATINGS)[number];

export const EXERCISE_ACTIVITY_KINDS = ['practice', 'test'] as const;
export type ExerciseActivityKind = (typeof EXERCISE_ACTIVITY_KINDS)[number];

export const EXERCISE_STAGES = [
  'worked',
  'scaffold',
  'answer',
  'reasoning',
  'feedback',
  'summary',
  'review',
  'finished',
  'cancelled',
] as const;
export type ExerciseStage = (typeof EXERCISE_STAGES)[number];

export const EXERCISE_JOB_STATUSES = ['queued', 'running', 'ready', 'failed', 'cancelled'] as const;
export type ExerciseJobStatus = (typeof EXERCISE_JOB_STATUSES)[number];

export const EXERCISE_PROMPT_MAX_LENGTH = 4096;
export const EXERCISE_REFERENCE_MAX_LENGTH = 2048;
export const EXERCISE_OPTION_MAX_LENGTH = 200;
export const EXERCISE_OPTIONS_MIN = 2;
export const EXERCISE_OPTIONS_MAX = 8;
export const EXERCISE_REASONING_MIN = 1;
export const EXERCISE_REASONING_MAX = 3;
export const EXERCISE_REASONING_PROMPT_MAX_LENGTH = 300;
export const EXERCISE_HELP_MAX_LENGTH = 1024;
export const EXERCISE_SOURCE_MAX_LENGTH = 300;
export const EXERCISE_ITEMS_MIN = 1;
export const EXERCISE_ITEMS_MAX = 8;
/** Maximum submitted free-text answer; persisted derived selection answers may be longer. */
export const EXERCISE_ANSWER_MAX_LENGTH = 2048;
/** Persisted answer cap, matching the study-step answer bound for derived selections. */
export const EXERCISE_DERIVED_ANSWER_MAX_LENGTH = 4096;
export const EXERCISE_REASON_MAX_LENGTH = 1024;
export const EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH = 2048;
export const EXERCISE_NOTICE_MAX_LENGTH = 1024;
export const EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH = EXERCISE_DERIVED_ANSWER_MAX_LENGTH;
export const EXERCISE_TITLE_MAX_LENGTH = 256;
export const EXERCISE_MODE_OWNER_MAX_LENGTH = 64;
export const EXERCISE_GENERATION_COUNT_MIN = 1;
export const EXERCISE_GENERATION_COUNT_MAX = 4;
export const EXERCISE_TEST_COUNT_MIN = 1;
export const EXERCISE_TEST_COUNT_MAX = EXERCISE_ITEMS_MAX;
export const EXERCISE_BANK_LIST_MAX = 100;
export const EXERCISE_CURSOR_MAX_LENGTH = 128;
export const EXERCISE_JOB_PINS_MAX = EXERCISE_GENERATION_COUNT_MAX;

export interface ExercisePin {
  questionId: string;
  questionRevision: number;
}

export interface ExerciseDraft {
  conceptId: string;
  mode: ExerciseMode;
  format: ExerciseFormat;
  prompt: string;
  options?: string[];
  /** 1-based option indices into `options`. */
  key?: number[];
  reference: string;
  reasoning?: string[];
  hint?: string;
  worked?: string;
  scaffold?: string;
  source?: string;
}

export interface ExerciseSummary extends ExercisePin {
  conceptId: string;
  mode: ExerciseMode;
  format: ExerciseFormat;
  prompt: string;
  origin: ExerciseOrigin;
  source?: string;
  status: ExerciseStatus;
  exposed: boolean;
}

export interface ExercisePreview extends ExerciseSummary {
  draft: ExerciseDraft;
}

export interface ExerciseFeedback {
  verdict: ExerciseVerdict;
  reference?: string;
  detail?: string;
}

export interface ExerciseItem extends ExercisePin {
  conceptId: string;
  conceptVersion: string;
  title: string;
  mode: ExerciseMode;
  format: ExerciseFormat;
  origin: ExerciseOrigin;
  source?: string;
  repeat: boolean;
  document: LearningDocument;
  reasoning: string[];
  answer?: string;
  selection?: string[];
  reasons: string[];
  assistance: ExerciseAssistance;
  feedback?: ExerciseFeedback;
  rating?: ExerciseRating;
  dismissed?: boolean;
}

export interface ExerciseActivity {
  kind: ExerciseActivityKind;
  stage: ExerciseStage;
  items: ExerciseItem[];
  /** Zero-based current item index. */
  index: number;
  /** Zero-based current reasoning position within the current item. */
  part: number;
  help?: string;
  scaffoldAnswer?: string;
  notice?: string;
  modeOwner?: string;
}

export interface ExerciseJob {
  jobId: string;
  status: ExerciseJobStatus;
  pins?: ExercisePin[];
  oneOff: boolean;
  notice?: string;
}

interface ExerciseActionBase {
  sessionId: string;
  operationId: string;
}

export type ExerciseMove = ExerciseActionBase & { stepId: string; revision: number } & (
    | { kind: 'respond'; answer: string; selection?: string[] }
    | { kind: 'navigate'; index: number }
    | { kind: 'revise'; part: number }
    | { kind: 'finishTest'; acceptGaps?: boolean }
    | { kind: 'rate'; outcome: ExerciseRating }
    | {
        kind:
          | 'guide'
          | 'independent'
          | 'hint'
          | 'reveal'
          | 'dispute'
          | 'cancel'
          | 'review'
          | 'dismiss'
          | 'transfer'
          | 'retry';
      }
  );

export type ExerciseAction =
  | (ExerciseActionBase &
      (
        | { kind: 'list'; conceptId?: string; before?: string }
        | { kind: 'inspect'; pin: ExercisePin }
        | { kind: 'retire'; pin: ExercisePin }
        | { kind: 'approve'; pin: ExercisePin }
        | { kind: 'save'; draft: ExerciseDraft; pin?: ExercisePin }
        | {
            kind: 'generate';
            conceptId: string;
            mode: ExerciseMode;
            modelId: string;
            count: number;
            oneOff: boolean;
            consent: true;
          }
        | { kind: 'job'; jobId: string }
        | { kind: 'cancelJob'; jobId: string }
        | {
            kind: 'start';
            conceptId?: string;
            mode?: ExerciseMode;
            pin?: ExercisePin;
            guided?: boolean;
            repeat?: boolean;
          }
        | { kind: 'test'; count: number; conceptId?: string; repeat?: boolean }
      ))
  | ExerciseMove;

export interface ExerciseResult {
  step?: StudyStep;
  session?: ChatSessionSummary;
  questions?: ExerciseSummary[];
  before?: string;
  preview?: ExercisePreview;
  notice?: string;
  job?: ExerciseJob;
}
