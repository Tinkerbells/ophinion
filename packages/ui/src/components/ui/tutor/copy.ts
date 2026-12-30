// New file (not derived from Paseo): stable visible and accessible labels for tutor UI.

import type { MessageId, Translate } from '../../../messages';
import type { StatusBadgeTone } from '../feedback';
import type { StudyOutcome } from '../study/types';
import type { TutorPresentMode, TutorProgramStatus } from './types';

export const OUTDATED_SUGGESTION_TITLE: MessageId = 'outdatedSuggestionTitle';
export const OUTDATED_SUGGESTION_MESSAGE: MessageId = 'outdatedSuggestionMessage';
export const ASSESSMENT_SUGGESTION_NOTE: MessageId = 'assessmentSuggestionNote';
export const PROGRAM_OFFER_NOTE: MessageId = 'programOfferNote';
export const PROGRAM_REVISION_FIELD_LABEL: MessageId = 'programRevisionField';
export const PROGRAM_REVISION_REQUIRED_MESSAGE: MessageId = 'programRevisionRequired';
export const PROGRAM_REJECT_TITLE: MessageId = 'programRejectTitle';
export const PROGRAM_REJECT_MESSAGE: MessageId = 'programRejectMessage';
export const PROGRAM_TOKEN_MISSING_CAPTION: MessageId = 'programTokenMissing';
export const PROGRAM_STALE_CAPTION: MessageId = 'programStaleCaption';
export const PROGRAM_SHOW_MORE_LABEL: MessageId = 'programShowMore';
export const TUTOR_ACCESS_OFF_MESSAGE: MessageId = 'tutorAccessOffMessage';
export const TUTOR_ACCESS_DESCRIPTION: MessageId = 'tutorAccessDescription';
export const TUTOR_ACCESS_LOCAL_NOTE: MessageId = 'tutorAccessLocalNote';
export const TUTOR_ACCESS_CHECKING_LABEL: MessageId = 'tutorAccessChecking';
export const TUTOR_ACCESS_UNAVAILABLE_TITLE: MessageId = 'tutorAccessUnavailableTitle';

export const TUTOR_PRESENT_TITLES: Record<TutorPresentMode, MessageId> = {
  explain: 'presentExplain',
  question: 'presentQuestion',
  hint: 'presentHint',
  example: 'presentExample',
  interview: 'presentInterview',
};

export const TUTOR_OUTCOME_LABELS: Record<StudyOutcome, MessageId> = {
  correct: 'outcomeCorrect',
  partial: 'outcomePartial',
  incorrect: 'outcomeIncorrect',
};

export const TUTOR_OUTCOME_TONES: Record<StudyOutcome, StatusBadgeTone> = {
  correct: 'success',
  partial: 'warning',
  incorrect: 'danger',
};

export const TUTOR_PROGRAM_STATUS_LABELS: Record<TutorProgramStatus, MessageId> = {
  queued: 'tutorStatusQueued',
  running: 'tutorStatusRunning',
  ready: 'tutorStatusReady',
  failed: 'tutorStatusFailed',
  cancelled: 'tutorStatusCancelled',
  applied: 'tutorStatusApplied',
  rejected: 'tutorStatusRejected',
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

export const TUTOR_PROGRAM_HEADINGS: Record<TutorProgramStatus | 'offer', MessageId> = {
  offer: 'programHeadingOffer',
  queued: 'programHeadingQueued',
  running: 'programHeadingRunning',
  ready: 'programHeadingReady',
  failed: 'programHeadingFailed',
  cancelled: 'programHeadingCancelled',
  applied: 'programHeadingApplied',
  rejected: 'programHeadingRejected',
};

export const TUTOR_PROGRAM_CONCEPT_STATUS_MESSAGES: Record<
  'created' | 'updated' | 'unchanged',
  MessageId
> = {
  created: 'conceptStatusCreated',
  updated: 'conceptStatusUpdated',
  unchanged: 'conceptStatusUnchanged',
};

export function programArticleLabel(
  hasState: boolean,
  status: TutorProgramStatus | undefined,
): MessageId {
  if (!hasState || status === undefined) return 'programArticleOffer';
  if (status === 'ready') return 'programArticleReview';
  if (status === 'applied') return 'programArticleApplied';
  return 'programArticleGeneration';
}

export function tutorSwitchLabel(modelLabel: string | undefined, t: Translate): string {
  const label = modelLabel?.trim();
  return label ? t('tutorAllowToolsFor', { name: label }) : t('tutorAllowTools');
}

export function formatProgramAttempts(attempts: number, maxAttempts: number, t: Translate): string {
  return t('formatProgramAttempts', { attempts, maxAttempts });
}

export function formatProgramConceptCount(visible: number, total: number, t: Translate): string {
  return t('formatProgramConceptCount', { visible, total });
}

export function formatProgramDiffSummary(
  summary: {
    readonly created: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly prerequisitesChanged: number;
  },
  t: Translate,
): string {
  return t('formatProgramDiffSummary', {
    created: summary.created,
    updated: summary.updated,
    unchanged: summary.unchanged,
    prerequisites: summary.prerequisitesChanged,
  });
}
