// New file (not derived from Paseo): stable visible and accessible labels for tutor UI.

import type { StatusBadgeTone } from '../feedback';
import type { StudyOutcome } from '../study/types';
import type { TutorPresentMode, TutorProgramStatus } from './types';

export const WITH_ASSISTANCE_LABEL = 'With assistance';
export const OUTDATED_SUGGESTION_TITLE = 'Outdated suggestion';
export const OUTDATED_SUGGESTION_MESSAGE =
  'This suggestion applies to an earlier answer revision and cannot be applied.';
export const ASSESSMENT_SUGGESTION_NOTE =
  'This is a suggestion, not recorded evidence. Confirm an outcome to save it.';
export const PROGRAM_OFFER_NOTE =
  'Generating a program changes nothing until you apply the reviewed result.';
export const PROGRAM_REVISION_FIELD_LABEL = 'What should change?';
export const PROGRAM_REVISION_REQUIRED_MESSAGE = 'Enter revision instructions.';
export const PROGRAM_REJECT_TITLE = 'Reject this program?';
export const PROGRAM_REJECT_MESSAGE =
  'Rejecting keeps your current graph unchanged. You can ask for another program later.';
export const PROGRAM_TOKEN_MISSING_CAPTION = 'Review token unavailable. Refresh the program state.';
export const PROGRAM_STALE_CAPTION =
  'This program offer is from an earlier message. Use the latest program offer.';
export const PROGRAM_SHOW_MORE_LABEL = 'Show more concepts';
export const TUTOR_ACCESS_OFF_MESSAGE =
  'You can study manually or turn on tutoring in Models settings.';
export const TUTOR_ACCESS_DESCRIPTION =
  'Let this model read your study plan and progress, ask questions and propose programs and ratings in chat. Submitting for feedback shares your answer with this model and may cost money. You confirm ratings and apply programs yourself.';
export const TUTOR_ACCESS_LOCAL_NOTE =
  'Tutor tools are local to this model and only run on tutor-enabled turns. You can turn access off at any time.';
export const TUTOR_ACCESS_CHECKING_LABEL = 'Checking tutor access…';
export const TUTOR_ACCESS_UNAVAILABLE_TITLE = 'Tutor access unavailable';

export const TUTOR_PRESENT_TITLES: Record<TutorPresentMode, string> = {
  explain: 'Tutor explanation',
  question: 'Tutor question',
  hint: 'Hint',
  example: 'Worked example',
  interview: 'Interview question',
};

export const TUTOR_OUTCOME_LABELS: Record<StudyOutcome, string> = {
  correct: 'Correct',
  partial: 'Partial',
  incorrect: 'Incorrect',
};

export const TUTOR_OUTCOME_TONES: Record<StudyOutcome, StatusBadgeTone> = {
  correct: 'success',
  partial: 'warning',
  incorrect: 'danger',
};

export const TUTOR_PROGRAM_STATUS_LABELS: Record<TutorProgramStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  ready: 'Ready for review',
  failed: 'Failed',
  cancelled: 'Cancelled',
  applied: 'Applied',
  rejected: 'Rejected',
};

export const TUTOR_PROGRAM_STATUS_TONES: Record<TutorProgramStatus, StatusBadgeTone | undefined> = {
  queued: 'warning',
  running: 'warning',
  ready: 'success',
  failed: 'danger',
  cancelled: undefined,
  applied: 'success',
  rejected: undefined,
};

export const TUTOR_PROGRAM_HEADINGS: Record<TutorProgramStatus | 'offer', string> = {
  offer: 'Draft a learning program',
  queued: 'Generating program',
  running: 'Generating program',
  ready: 'Review program',
  failed: 'Program generation failed',
  cancelled: 'Program generation cancelled',
  applied: 'Program applied',
  rejected: 'Program rejected',
};

export const TUTOR_PROGRAM_CONCEPT_STATUS_LABELS: Record<
  'created' | 'updated' | 'unchanged',
  string
> = {
  created: 'New',
  updated: 'Updated',
  unchanged: 'Unchanged',
};

export function programArticleLabel(
  hasState: boolean,
  status: TutorProgramStatus | undefined,
): string {
  if (!hasState || status === undefined) return 'Program offer';
  if (status === 'ready') return 'Program review';
  if (status === 'applied') return 'Program applied';
  return 'Program generation';
}

export function tutorSwitchLabel(modelLabel: string | undefined): string {
  const label = modelLabel?.trim();
  return label ? `Allow tutor tools for ${label}` : 'Allow tutor tools';
}

export function formatProgramAttempts(attempts: number, maxAttempts: number): string {
  return `Attempt ${attempts} of ${maxAttempts}`;
}

export function formatProgramConceptCount(visible: number, total: number): string {
  return `Showing ${visible} of ${total} concepts.`;
}

export function formatProgramDiffSummary(summary: {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly prerequisitesChanged: number;
}): string {
  return `${summary.created} new · ${summary.updated} updated · ${summary.unchanged} unchanged · ${summary.prerequisitesChanged} prerequisite changes`;
}
