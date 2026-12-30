// New file (not derived from Paseo): deterministic study labels, copy and phase rules shared by
// the study card and home surfaces.

import type {
  ExerciseActivityKind,
  ExerciseAssistance,
  ExerciseFormat,
  ExerciseMode,
  ExerciseOrigin,
  ExerciseRating,
  ExerciseStage,
  ExerciseVerdict,
} from '@ophinion/protocol/llm';
import type { MessageId, Translate } from '../../../messages';
import type { StatusBadgeTone } from '../feedback';
import type {
  StudyEmptyReason,
  StudyMastery,
  StudyOutcome,
  StudyPhase,
  StudyReason,
  StudyStep,
} from './types';
import { documentHasRevealBlock } from './learning-document-logic';

export const STUDY_REASON_MESSAGES: Record<StudyReason, MessageId> = {
  new: 'reasonNew',
  review: 'reasonReview',
  relearn: 'reasonRelearn',
  diagnostic: 'reasonDiagnostic',
};

export const STUDY_OUTCOME_MESSAGES: Record<StudyOutcome, MessageId> = {
  correct: 'outcomeCorrect',
  partial: 'outcomePartial',
  incorrect: 'outcomeIncorrect',
};

export const STUDY_MASTERY_MESSAGES: Record<StudyMastery, MessageId> = {
  unseen: 'masteryUnseen',
  learning: 'masteryLearning',
  reviewing: 'masteryReviewing',
  mastered: 'masteryMastered',
};

export const STUDY_OUTCOME_TONES: Record<StudyOutcome, StatusBadgeTone> = {
  correct: 'success',
  partial: 'warning',
  incorrect: 'danger',
};

export function feedbackDisclosure(modelId: string, t: Translate): string {
  return t('feedbackDisclosure', { model: modelId });
}

export const EMPTY_NOTICE_COPY: Record<
  StudyEmptyReason,
  { readonly title: MessageId; readonly message: MessageId }
> = {
  no_concepts: { title: 'emptyNoConceptsTitle', message: 'emptyNoConceptsMessage' },
  no_reviews: { title: 'emptyNoReviewsTitle', message: 'emptyNoReviewsMessage' },
  nothing_due: { title: 'emptyNothingDueTitle', message: 'emptyNothingDueMessage' },
  exhausted: { title: 'emptyExhaustedTitle', message: 'emptyExhaustedMessage' },
};

export function studyReasonTone(reason: StudyReason): StatusBadgeTone | undefined {
  return reason === 'relearn' ? 'warning' : undefined;
}

export function canRevealStep(step: StudyStep, interactive: boolean): boolean {
  if (!interactive || step.readOnly === true || step.revealed) return false;
  return (
    step.phase === 'explaining' ||
    step.phase === 'awaiting_answer' ||
    step.phase === 'discussing' ||
    step.phase === 'awaiting_assessment'
  );
}

export function showsAssessment(phase: StudyPhase): boolean {
  return phase === 'discussing' || phase === 'awaiting_assessment';
}

export function showsBegin(phase: StudyPhase): boolean {
  return phase === 'explaining';
}

export function showsSkip(phase: StudyPhase): boolean {
  return (
    phase === 'explaining' ||
    phase === 'awaiting_answer' ||
    phase === 'discussing' ||
    phase === 'awaiting_assessment'
  );
}

export function showsOutcomeActions(phase: StudyPhase): boolean {
  return phase === 'completed' || phase === 'skipped';
}

/** Generated documents choose where the reference reveal appears. */
export function showsDocumentReveal(step: StudyStep, interactive: boolean): boolean {
  return documentHasRevealBlock(step.tutorRequest?.document) && canRevealStep(step, interactive);
}

/** Legacy cards keep reveal in the actions menu; documents never duplicate or invent it. */
export function showsMenuReveal(step: StudyStep, interactive: boolean): boolean {
  return step.tutorRequest?.document === undefined && canRevealStep(step, interactive);
}

export const EXERCISE_KIND_LABELS: Record<ExerciseActivityKind, MessageId> = {
  practice: 'exerciseKindPractice',
  test: 'exerciseKindTest',
};

export const EXERCISE_STAGE_LABELS: Record<ExerciseStage, MessageId> = {
  worked: 'stageWorked',
  scaffold: 'stageScaffold',
  answer: 'stageAnswer',
  reasoning: 'stageReasoning',
  feedback: 'stageFeedback',
  summary: 'stageSummary',
  review: 'stageReview',
  finished: 'stageFinished',
  cancelled: 'stageCancelled',
};

export const EXERCISE_MODE_LABELS: Record<ExerciseMode, MessageId> = {
  recall: 'modeRecall',
  diagnostic: 'modeDiagnosticCopy',
  explain: 'modeExplain',
  code_reading: 'modeCodeReading',
};

export const EXERCISE_FORMAT_LABELS: Record<ExerciseFormat, MessageId> = {
  answer: 'formatAnswer',
  choice: 'formatChoice',
  multiChoice: 'formatMultiChoice',
  ordering: 'formatOrdering',
};

export const EXERCISE_ORIGIN_LABELS: Record<ExerciseOrigin, MessageId> = {
  manual: 'originManual',
  sourced: 'originSourced',
  generated: 'originGenerated',
};

export const EXERCISE_VERDICT_LABELS: Record<ExerciseVerdict, MessageId> = {
  correct: 'verdictCorrect',
  incorrect: 'verdictIncorrect',
  pending: 'verdictPending',
  unavailable: 'verdictUnavailable',
};

export const EXERCISE_RATING_LABELS: Record<ExerciseRating, MessageId> = {
  correct: 'ratingCorrect',
  partial: 'ratingPartial',
  incorrect: 'ratingIncorrect',
};

export function exerciseAssistanceLabel(assistance: ExerciseAssistance, t: Translate): string {
  return t('exerciseAssistance', { assistance });
}

export const EXERCISE_UNANSWERED_LABEL: MessageId = 'exerciseUnanswered';
export const EXERCISE_DISMISSED_LABEL: MessageId = 'exerciseDismissed';
export const EXERCISE_REPEAT_LABEL: MessageId = 'exerciseRepeat';
export const EXERCISE_NOTICE_TITLE: MessageId = 'exerciseNoticeTitle';
export const EXERCISE_WORKED_SECTION_TITLE: MessageId = 'exerciseWorkedTitle';
export const EXERCISE_SCAFFOLD_SECTION_TITLE: MessageId = 'exerciseScaffoldTitle';
export const EXERCISE_HINT_SECTION_TITLE: MessageId = 'exerciseHintTitle';
export const EXERCISE_REFERENCE_SECTION_TITLE: MessageId = 'exerciseReferenceTitle';
export const EXERCISE_EXPLANATION_SECTION_TITLE: MessageId = 'exerciseExplanationTitle';
export const EXERCISE_REASONING_SECTION_TITLE: MessageId = 'exerciseReasoningTitle';
export const EXERCISE_ANSWER_SECTION_TITLE: MessageId = 'exerciseAnswerTitle';
export const EXERCISE_SCAFFOLD_ANSWER_SECTION_TITLE: MessageId = 'exerciseScaffoldAnswerTitle';
export const EXERCISE_PREVIOUS_WORK_SECTION_TITLE: MessageId = 'exercisePreviousWorkTitle';
export const EXERCISE_RATE_CORRECT_LABEL: MessageId = 'exerciseRateCorrect';
export const EXERCISE_RATE_PARTIAL_LABEL: MessageId = 'exerciseRatePartial';
export const EXERCISE_RATE_INCORRECT_LABEL: MessageId = 'exerciseRateIncorrect';
export const EXERCISE_HINT_LABEL: MessageId = 'exerciseShowHint';
export const EXERCISE_REVEAL_LABEL: MessageId = 'exerciseRevealAnswer';
export const EXERCISE_GUIDE_LABEL: MessageId = 'exerciseGuide';
export const EXERCISE_INDEPENDENT_LABEL: MessageId = 'exerciseIndependent';
export const EXERCISE_RETRY_LABEL: MessageId = 'exerciseRetry';
export const EXERCISE_TRANSFER_LABEL: MessageId = 'exerciseTransfer';
export const EXERCISE_DISPUTE_LABEL: MessageId = 'exerciseDispute';
export const EXERCISE_DISMISS_LABEL: MessageId = 'exerciseDismiss';
export const EXERCISE_CANCEL_LABEL: MessageId = 'exerciseCancel';
export const EXERCISE_PREVIOUS_LABEL: MessageId = 'exercisePrevious';
export const EXERCISE_NEXT_LABEL: MessageId = 'exerciseNext';
export const EXERCISE_SUBMIT_TEST_LABEL: MessageId = 'exerciseSubmitTest';
export const EXERCISE_SUBMIT_ANYWAY_LABEL: MessageId = 'exerciseSubmitAnyway';
export const EXERCISE_KEEP_WORKING_LABEL: MessageId = 'exerciseKeepWorking';
export const EXERCISE_REVIEW_ANSWERS_LABEL: MessageId = 'exerciseReviewAnswers';
export const EXERCISE_SUBMIT_TEST_TITLE: MessageId = 'exerciseSubmitTestTitle';
export const EXERCISE_CANCEL_PRACTICE_TITLE: MessageId = 'exerciseCancelPracticeTitle';
export const EXERCISE_CANCEL_TEST_TITLE: MessageId = 'exerciseCancelTestTitle';
export const EXERCISE_CANCEL_PRACTICE_CONFIRM_LABEL: MessageId = 'exerciseCancelPracticeConfirm';
export const EXERCISE_CANCEL_TEST_CONFIRM_LABEL: MessageId = 'exerciseCancelTestConfirm';
export const EXERCISE_TEST_WITHHELD_COPY: MessageId = 'exerciseTestWithheld';
export const EXERCISE_SCAFFOLD_HINT_COPY: MessageId = 'exerciseScaffoldHint';
export const EXERCISE_REASONING_HINT_COPY: MessageId = 'exerciseReasoningHint';
export const EXERCISE_CANCEL_BODY: MessageId = 'exerciseCancelBody';
export const EXERCISE_CANCELLED_PRACTICE_COPY: MessageId = 'exerciseCancelledPractice';
export const EXERCISE_CANCELLED_TEST_COPY: MessageId = 'exerciseCancelledTest';
export const EXERCISE_EMPTY_COPY: MessageId = 'exerciseEmpty';

export function exercisePositionLabel(index: number, total: number, t: Translate): string {
  return t('exercisePosition', { index: index + 1, total });
}

export function exerciseAnsweredLabel(answered: number, total: number, t: Translate): string {
  return t('exerciseAnswered', { answered, total });
}

export function exerciseReasoningProgressLabel(part: number, total: number, t: Translate): string {
  return t('exerciseReasoningProgress', { part: part + 1, total });
}

export function exerciseReviseLabel(part: number, t: Translate): string {
  return t('exerciseRevise', { part: part + 1 });
}

export function exerciseReviewProgressLabel(position: number, total: number, t: Translate): string {
  return t('exerciseReviewProgress', { position, total });
}

export function exerciseSummaryCountLabel(label: string, count: number): string {
  return `${label}: ${count}`;
}

export function exerciseGapWarning(unanswered: number, t: Translate): string {
  return t('exerciseGapWarning', { count: unanswered });
}

export function exerciseSubmitConfirmation(total: number, t: Translate): string {
  return t('exerciseSubmitConfirmation', { total });
}
