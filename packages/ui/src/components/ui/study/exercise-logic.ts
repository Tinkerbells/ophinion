// New file (not derived from Paseo): pure exercise activity stage, availability and summary rules
// shared by the exercise card and the session workspace composer gate.

import type {
  ExerciseActivity,
  ExerciseItem,
  ExerciseStage,
  ExerciseVerdict,
  LearningBlock,
} from '@ophinion/protocol/llm';

import type { ExerciseControls, StudyStep } from './types';

export type ExerciseItemStatus = 'unanswered' | ExerciseVerdict;

export interface ExerciseSummaryCounts {
  readonly answered: number;
  readonly unanswered: number;
  readonly correct: number;
  readonly incorrect: number;
  readonly pending: number;
  readonly unavailable: number;
}

export interface ExerciseReviewProgress {
  readonly position: number;
  readonly total: number;
}

const ACTIVE_GUIDANCE_STAGES: readonly ExerciseStage[] = [
  'worked',
  'scaffold',
  'answer',
  'reasoning',
];
const HELP_STAGES: readonly ExerciseStage[] = ['worked', 'scaffold', 'answer', 'reasoning'];
const REVIEWABLE_STAGES: readonly ExerciseStage[] = ['feedback', 'review'];

/** Finished and cancelled activities never accept live exercise moves. */
export function isActiveExerciseStage(stage: ExerciseStage): boolean {
  return stage !== 'finished' && stage !== 'cancelled';
}

/**
 * Live controls belong only to an interactive, non-read-only step in an active exercise stage and
 * only when the supplied controls carry the exact step id and revision.
 */
export function activeExerciseControls(
  step: StudyStep,
  interactive: boolean,
  controls: ExerciseControls | undefined,
): ExerciseControls | undefined {
  if (!interactive || step.readOnly === true) return undefined;
  const activity = step.exercise;
  if (activity === undefined || !isActiveExerciseStage(activity.stage)) return undefined;
  if (controls === undefined) return undefined;
  if (controls.stepId !== step.id || controls.revision !== step.revision) return undefined;
  return controls;
}

export function exerciseCurrentItem(activity: ExerciseActivity): ExerciseItem | undefined {
  return activity.items[activity.index];
}

const SUMMARY_PROMPT_MAX_LENGTH = 120;

function summaryPromptTextOfBlock(block: LearningBlock): string | undefined {
  switch (block.kind) {
    case 'markdown':
    case 'example':
    case 'codeTrace':
      return block.text;
    case 'choice':
    case 'multiChoice':
    case 'ordering':
    case 'matching':
    case 'input':
      return block.label;
    default:
      return undefined;
  }
}

function firstReadableTextLine(text: string): string | undefined {
  for (const candidate of text.split(/\r?\n/)) {
    const line = candidate.trim();
    if (line.length === 0 || /^(?:```+|~~~+)/.test(line)) continue;
    return line;
  }
  return undefined;
}

/**
 * Bounded plain-text first prompt line for summary identification. Reads the first readable line
 * from the normalized document as text only; never parses or executes Markdown or code.
 */
export function exerciseSummaryPromptLine(
  item: ExerciseItem,
  maxLength: number = SUMMARY_PROMPT_MAX_LENGTH,
): string {
  let raw: string | undefined;
  for (const block of item.document.blocks) {
    const text = summaryPromptTextOfBlock(block);
    if (text === undefined) continue;
    raw = firstReadableTextLine(text);
    if (raw !== undefined) break;
  }
  if (raw === undefined) return '';
  const normalized = raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length === 0 || maxLength <= 0) return '';
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return '…';
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * A question counts as answered only after a submitted value and every required reasoning
 * response are stored on the item.
 */
export function exerciseItemAnswered(item: ExerciseItem): boolean {
  if (item.reasoning.length !== item.reasons.length) return false;
  for (const reason of item.reasons) {
    if (reason.trim().length === 0) return false;
  }
  if (item.answer !== undefined && item.answer.trim().length > 0) return true;
  return item.selection !== undefined && item.selection.length > 0;
}

export function exerciseItemStatus(item: ExerciseItem): ExerciseItemStatus {
  if (!exerciseItemAnswered(item)) return 'unanswered';
  return item.feedback?.verdict ?? 'pending';
}

export function exerciseAnsweredCount(items: readonly ExerciseItem[]): number {
  let count = 0;
  for (const item of items) {
    if (exerciseItemAnswered(item)) count += 1;
  }
  return count;
}

export function exerciseUnansweredCount(items: readonly ExerciseItem[]): number {
  return items.length - exerciseAnsweredCount(items);
}

export function exerciseSummaryCounts(items: readonly ExerciseItem[]): ExerciseSummaryCounts {
  let answered = 0;
  let unanswered = 0;
  let correct = 0;
  let incorrect = 0;
  let pending = 0;
  let unavailable = 0;
  for (const item of items) {
    if (!exerciseItemAnswered(item)) {
      unanswered += 1;
      continue;
    }
    answered += 1;
    const verdict = item.feedback?.verdict ?? 'pending';
    if (verdict === 'correct') correct += 1;
    else if (verdict === 'incorrect') incorrect += 1;
    else if (verdict === 'unavailable') unavailable += 1;
    else pending += 1;
  }
  return { answered, unanswered, correct, incorrect, pending, unavailable };
}

/** Guided transfer shows already committed practice items before the current independent one. */
export function exercisePreviousItems(activity: ExerciseActivity): readonly ExerciseItem[] {
  if (activity.kind !== 'practice') return [];
  const end = Math.min(Math.max(activity.index, 0), activity.items.length);
  return activity.items.slice(0, end);
}

export function exerciseReviewIndexes(items: readonly ExerciseItem[]): readonly number[] {
  const indexes: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item !== undefined && exerciseItemAnswered(item)) indexes.push(index);
  }
  return indexes;
}

/** Position among answered items during test review; null when nothing is being reviewed. */
export function exerciseReviewProgress(activity: ExerciseActivity): ExerciseReviewProgress | null {
  const indexes = exerciseReviewIndexes(activity.items);
  const position = indexes.indexOf(activity.index) + 1;
  if (indexes.length === 0 || position <= 0) return null;
  return { position, total: indexes.length };
}

export function exerciseSelectionEditable(
  activity: ExerciseActivity,
  controls: ExerciseControls | undefined,
): boolean {
  return controls !== undefined && activity.stage === 'answer';
}

export function exerciseCanHint(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (activity.kind !== 'practice') return false;
  if (activity.stage !== 'answer' && activity.stage !== 'reasoning') return false;
  return item.assistance !== 'revealed' && item.assistance !== 'scaffold';
}

export function exerciseCanReveal(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (activity.kind !== 'practice') return false;
  if (!HELP_STAGES.includes(activity.stage)) return false;
  return item.assistance !== 'revealed';
}

export function exerciseCanGuide(activity: ExerciseActivity): boolean {
  return activity.kind === 'practice' && activity.stage === 'worked';
}

export function exerciseCanIndependent(activity: ExerciseActivity): boolean {
  return (
    activity.kind === 'practice' && (activity.stage === 'worked' || activity.stage === 'scaffold')
  );
}

/**
 * Reasoning revision is available for already answered parts during practice feedback and active
 * practice/test reasoning, and when returning to a submitted test answer before final submission.
 * History, review after final submission and the currently active reasoning part are excluded.
 */
export function exerciseCanReviseReasoning(
  activity: ExerciseActivity,
  item: ExerciseItem,
  index: number,
  controls: ExerciseControls | undefined,
): boolean {
  if (controls === undefined) return false;
  if (!isActiveExerciseStage(activity.stage)) return false;
  const stageAllowed =
    activity.kind === 'practice'
      ? activity.stage === 'reasoning' || activity.stage === 'feedback'
      : activity.stage === 'answer' || activity.stage === 'reasoning';
  if (!stageAllowed) return false;
  if (activity.stage === 'reasoning' && index === activity.part) return false;
  if (!Number.isInteger(index) || index < 0 || index >= item.reasoning.length) return false;
  const reason = item.reasons[index];
  return reason !== undefined && reason.trim().length > 0;
}

export function exerciseCanRetry(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (activity.kind !== 'practice' || activity.stage !== 'feedback') return false;
  return item.dismissed !== true && item.rating === undefined;
}

export function exerciseCanTransfer(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (activity.kind !== 'practice') return false;
  if (activity.stage !== 'scaffold' && activity.stage !== 'feedback') return false;
  return item.dismissed !== true;
}

export function exerciseCanDispute(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (!REVIEWABLE_STAGES.includes(activity.stage)) return false;
  const stageMatches =
    (activity.kind === 'practice' && activity.stage === 'feedback') ||
    (activity.kind === 'test' && activity.stage === 'review');
  return stageMatches && item.dismissed !== true;
}

export function exerciseCanDismiss(activity: ExerciseActivity, item: ExerciseItem): boolean {
  return exerciseCanDispute(activity, item);
}

export function exerciseCanRate(activity: ExerciseActivity, item: ExerciseItem): boolean {
  if (!exerciseCanDispute(activity, item)) return false;
  if (!exerciseItemAnswered(item)) return false;
  return item.rating === undefined;
}

/** Cancelling abandons active work; submitted tests and released feedback close via dismiss. */
export function exerciseCanCancel(activity: ExerciseActivity): boolean {
  if (activity.kind === 'test') {
    return activity.stage === 'answer' || activity.stage === 'reasoning';
  }
  return ACTIVE_GUIDANCE_STAGES.includes(activity.stage);
}

export function exerciseCanReview(activity: ExerciseActivity): boolean {
  return activity.kind === 'test' && activity.stage === 'summary';
}

export function exerciseCanTestNavigate(activity: ExerciseActivity): boolean {
  return (
    activity.kind === 'test' && (activity.stage === 'answer' || activity.stage === 'reasoning')
  );
}

export function exerciseCanSubmitTest(activity: ExerciseActivity): boolean {
  return exerciseCanTestNavigate(activity);
}

export function exerciseHelpVisible(activity: ExerciseActivity): boolean {
  return HELP_STAGES.includes(activity.stage);
}

/**
 * Synthetic document step for one exercise item so the shared LearningDocumentView can render
 * option selections with stable item-scoped interaction state.
 */
export function exerciseDocumentStep(step: StudyStep, item: ExerciseItem): StudyStep {
  return {
    ...step,
    id: `${step.id}:exercise:${item.questionId}:${item.questionRevision}`,
    revision: item.questionRevision,
    conceptId: item.conceptId,
    conceptVersion: item.conceptVersion,
    title: item.title,
    prompt: item.title,
    answer: item.answer,
    selection: item.selection,
    revealed: false,
    outcome: undefined,
    readOnly: undefined,
    exercise: undefined,
    tutorRequest: undefined,
  };
}
