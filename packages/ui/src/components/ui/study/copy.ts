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

export const STUDY_REASON_LABELS: Record<StudyReason, string> = {
  new: 'New',
  review: 'Review',
  relearn: 'Relearn',
  diagnostic: 'Diagnostic',
};

export const STUDY_OUTCOME_LABELS: Record<StudyOutcome, string> = {
  correct: 'Correct',
  partial: 'Partial',
  incorrect: 'Incorrect',
};

export const STUDY_MASTERY_LABELS: Record<StudyMastery, string> = {
  unseen: 'Unseen',
  learning: 'Learning',
  reviewing: 'Reviewing',
  mastered: 'Mastered',
};

export const STUDY_OUTCOME_TONES: Record<StudyOutcome, StatusBadgeTone> = {
  correct: 'success',
  partial: 'warning',
  incorrect: 'danger',
};

export const NO_REFERENCE_MESSAGE = 'No reference provided for this concept.';

export const STUDY_ACTIONS_LABEL = 'Study actions';
export const ASK_QUESTION_LABEL = 'Ask a question';
export const BACK_TO_ANSWER_LABEL = 'Back to answer';
export const SUBMIT_FEEDBACK_LABEL = 'Submit for feedback';
export const SUBMIT_MANUALLY_LABEL = 'Submit manually';
export const SEND_CHAT_LABEL = 'Send';
export const ANSWER_INPUT_LABEL = 'Answer';
export const MESSAGE_INPUT_LABEL = 'Message';
export const REVEAL_REFERENCE_LABEL = 'Reveal reference';
export const HINT_ACTION_LABEL = 'Hint';
export const EXAMPLE_SECTION_TITLE = 'Example';
export const WIDGET_UNAVAILABLE_NOTE =
  'This interactive step is unavailable here. Answer in the composer below.';
export const SELECTED_OPTION_LABEL = 'Selected';
export const NOT_SELECTED_OPTION_LABEL = 'Not selected';
export const COPY_EXERCISE_LABEL = 'Copy exercise';
export const EXERCISE_COPIED_LABEL = 'Copied';

export function feedbackDisclosure(modelId: string): string {
  return `Shares your answer with ${modelId}. Fees may apply.`;
}

export const EMPTY_NOTICE_COPY: Record<
  StudyEmptyReason,
  { readonly title: string; readonly message: string }
> = {
  no_concepts: {
    title: 'No concepts yet',
    message: 'Create your first concept in chat to start learning.',
  },
  no_reviews: {
    title: 'No reviews due',
    message:
      'No concepts are scheduled for review right now. Start new material or check your level.',
  },
  nothing_due: {
    title: 'Nothing is due right now',
    message: 'No current item is eligible. Refresh to check again or finish the session.',
  },
  exhausted: {
    title: 'No eligible items left',
    message: 'Nothing else is available in this pass. Refresh or finish the session.',
  },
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

export const EXERCISE_KIND_LABELS: Record<ExerciseActivityKind, string> = {
  practice: 'Practice',
  test: 'Test',
};

export const EXERCISE_STAGE_LABELS: Record<ExerciseStage, string> = {
  worked: 'Worked example',
  scaffold: 'Scaffold',
  answer: 'Answer',
  reasoning: 'Reasoning',
  feedback: 'Feedback',
  summary: 'Summary',
  review: 'Review',
  finished: 'Finished',
  cancelled: 'Cancelled',
};

export const EXERCISE_MODE_LABELS: Record<ExerciseMode, string> = {
  recall: 'Recall',
  diagnostic: 'Diagnostic',
  explain: 'Explain',
  code_reading: 'Code reading',
};

export const EXERCISE_FORMAT_LABELS: Record<ExerciseFormat, string> = {
  answer: 'Free text',
  choice: 'Single choice',
  multiChoice: 'Multiple selection',
  ordering: 'Ordering',
};

export const EXERCISE_ORIGIN_LABELS: Record<ExerciseOrigin, string> = {
  manual: 'Manual',
  sourced: 'Sourced',
  generated: 'Generated',
};

export const EXERCISE_VERDICT_LABELS: Record<ExerciseVerdict, string> = {
  correct: 'Correct',
  incorrect: 'Incorrect',
  pending: 'Pending evaluation',
  unavailable: 'Feedback unavailable',
};

export const EXERCISE_RATING_LABELS: Record<ExerciseRating, string> = {
  correct: 'correct',
  partial: 'partial',
  incorrect: 'incorrect',
};

export function exerciseAssistanceLabel(assistance: ExerciseAssistance): string {
  return `Assistance: ${assistance}`;
}

export const EXERCISE_UNANSWERED_LABEL = 'Unanswered';
export const EXERCISE_DISMISSED_LABEL = 'Dismissed';
export const EXERCISE_REPEAT_LABEL = 'Repeat question';
export const EXERCISE_NOTICE_TITLE = 'Exercise notice';
export const EXERCISE_WORKED_SECTION_TITLE = 'Worked example';
export const EXERCISE_SCAFFOLD_SECTION_TITLE = 'Scaffold';
export const EXERCISE_HINT_SECTION_TITLE = 'Hint';
export const EXERCISE_REFERENCE_SECTION_TITLE = 'Reference';
export const EXERCISE_EXPLANATION_SECTION_TITLE = 'Explanation';
export const EXERCISE_REASONING_SECTION_TITLE = 'Reasoning';
export const EXERCISE_ANSWER_SECTION_TITLE = 'Your answer';
export const EXERCISE_SCAFFOLD_ANSWER_SECTION_TITLE = 'Your scaffold';
export const EXERCISE_PREVIOUS_WORK_SECTION_TITLE = 'Previous work';
export const EXERCISE_RATE_CORRECT_LABEL = 'Confirm correct';
export const EXERCISE_RATE_PARTIAL_LABEL = 'Confirm partial';
export const EXERCISE_RATE_INCORRECT_LABEL = 'Confirm incorrect';
export const EXERCISE_HINT_LABEL = 'Show hint';
export const EXERCISE_REVEAL_LABEL = 'Reveal answer';
export const EXERCISE_GUIDE_LABEL = 'Continue with scaffold';
export const EXERCISE_INDEPENDENT_LABEL = 'Try independently';
export const EXERCISE_RETRY_LABEL = 'Try again';
export const EXERCISE_TRANSFER_LABEL = 'Try a transfer problem';
export const EXERCISE_DISPUTE_LABEL = 'Dispute';
export const EXERCISE_DISMISS_LABEL = 'Dismiss';
export const EXERCISE_CANCEL_LABEL = 'Cancel';
export const EXERCISE_PREVIOUS_LABEL = 'Previous';
export const EXERCISE_NEXT_LABEL = 'Next';
export const EXERCISE_SUBMIT_TEST_LABEL = 'Submit test';
export const EXERCISE_SUBMIT_ANYWAY_LABEL = 'Submit anyway';
export const EXERCISE_KEEP_WORKING_LABEL = 'Keep working';
export const EXERCISE_REVIEW_ANSWERS_LABEL = 'Review answers';
export const EXERCISE_SUBMIT_TEST_TITLE = 'Submit test?';
export const EXERCISE_CANCEL_PRACTICE_TITLE = 'Cancel practice?';
export const EXERCISE_CANCEL_TEST_TITLE = 'Cancel test?';
export const EXERCISE_CANCEL_PRACTICE_CONFIRM_LABEL = 'Cancel practice';
export const EXERCISE_CANCEL_TEST_CONFIRM_LABEL = 'Cancel test';
export const EXERCISE_TEST_WITHHELD_COPY =
  'Answers and verdicts are revealed after you submit the test.';
export const EXERCISE_SCAFFOLD_HINT_COPY = 'Complete the missing step in the composer below.';
export const EXERCISE_REASONING_HINT_COPY = 'Write your explanation in the composer below.';
export const EXERCISE_CANCEL_BODY = 'No answers will be recorded.';
export const EXERCISE_CANCELLED_PRACTICE_COPY = 'This practice was cancelled.';
export const EXERCISE_CANCELLED_TEST_COPY = 'This test was cancelled. No answers were recorded.';
export const EXERCISE_EMPTY_COPY = 'No exercise item is available.';

export function exercisePositionLabel(index: number, total: number): string {
  return `Question ${index + 1} of ${total}`;
}

export function exerciseAnsweredLabel(answered: number, total: number): string {
  return `Answered ${answered} of ${total}`;
}

export function exerciseReasoningProgressLabel(part: number, total: number): string {
  return `Part ${part + 1} of ${total}`;
}

export function exerciseReviseLabel(part: number): string {
  return `Revise part ${part + 1}`;
}

export function exerciseReviewProgressLabel(position: number, total: number): string {
  return `Review ${position} of ${total}`;
}

export function exerciseSummaryCountLabel(label: string, count: number): string {
  return `${label}: ${count}`;
}

export function exerciseGapWarning(unanswered: number): string {
  return `Unanswered: ${unanswered}. Unanswered questions will be recorded as gaps and cannot be rated.`;
}

export function exerciseSubmitConfirmation(total: number): string {
  return `All ${total} answers are submitted. You can review each answer before confirming a rating.`;
}
