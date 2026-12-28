import { describe, expect, test } from 'vitest';

import type { LearningDocument } from '@ophinion/protocol/llm';

import {
  canRevealStep,
  EMPTY_NOTICE_COPY,
  NO_REFERENCE_MESSAGE,
  showsAssessment,
  showsBegin,
  showsDocumentReveal,
  showsMenuReveal,
  showsOutcomeActions,
  showsSkip,
  STUDY_MASTERY_LABELS,
  STUDY_OUTCOME_LABELS,
  STUDY_OUTCOME_TONES,
  STUDY_REASON_LABELS,
} from './copy';
import type { StudyStep } from './types';

const baseStep: StudyStep = {
  id: 'step-1',
  sessionId: 'session-1',
  conceptId: 'closures',
  conceptVersion: 'v1',
  title: 'Closure scope',
  topic: 'JavaScript',
  prompt: 'Explain what a closure captures.',
  mode: 'recall',
  reason: 'review',
  phase: 'awaiting_answer',
  revision: 1,
  revealed: false,
};

describe('study phase rules', () => {
  test('reveal stays available while testing until it is already requested', () => {
    expect(canRevealStep(baseStep, true)).toBe(true);
    expect(canRevealStep({ ...baseStep, revealed: true }, true)).toBe(false);
    expect(canRevealStep({ ...baseStep, readOnly: true }, true)).toBe(false);
    expect(canRevealStep(baseStep, false)).toBe(false);
    expect(canRevealStep({ ...baseStep, phase: 'completed' }, true)).toBe(false);
    expect(canRevealStep({ ...baseStep, phase: 'skipped' }, true)).toBe(false);
  });

  test('assessment appears for discussion and awaiting assessment only', () => {
    expect(showsAssessment('discussing')).toBe(true);
    expect(showsAssessment('awaiting_assessment')).toBe(true);
    expect(showsAssessment('awaiting_answer')).toBe(false);
    expect(showsAssessment('completed')).toBe(false);
  });

  test('begin, skip and continuation are confined to their phases', () => {
    expect(showsBegin('explaining')).toBe(true);
    expect(showsBegin('awaiting_answer')).toBe(false);
    for (const phase of [
      'explaining',
      'awaiting_answer',
      'discussing',
      'awaiting_assessment',
    ] as const) {
      expect(showsSkip(phase)).toBe(true);
      expect(showsOutcomeActions(phase)).toBe(false);
    }
    expect(showsSkip('completed')).toBe(false);
    expect(showsSkip('skipped')).toBe(false);
    expect(showsOutcomeActions('completed')).toBe(true);
    expect(showsOutcomeActions('skipped')).toBe(true);
  });
});

const documentWith = (blocks: LearningDocument['blocks']): LearningDocument => ({
  version: 1,
  occurrenceId: 'occ-1',
  blocks,
});

const choiceOnlyDocument = documentWith([
  {
    id: 'b-choice',
    kind: 'choice',
    label: 'Pick one',
    options: [
      { id: 'opt-a', label: 'Alpha' },
      { id: 'opt-b', label: 'Beta' },
    ],
  },
  { id: 'b-submit', kind: 'submit' },
]);

const revealDocument = documentWith([
  ...choiceOnlyDocument.blocks,
  { id: 'b-reveal', kind: 'reveal' },
]);

describe('generated document reveal rules', () => {
  const withDocument = (document: LearningDocument): StudyStep => ({
    ...baseStep,
    tutorRequest: {
      messageId: 'message-1',
      callId: 'call-1',
      modelId: 'model-1',
      document,
    },
  });

  test('documents without a reveal block never offer reveal in the menu', () => {
    const step = withDocument(choiceOnlyDocument);
    expect(showsDocumentReveal(step, true)).toBe(false);
    expect(showsMenuReveal(step, true)).toBe(false);
  });

  test('documents with a reveal block place it in the document, not twice', () => {
    const step = withDocument(revealDocument);
    expect(showsDocumentReveal(step, true)).toBe(true);
    expect(showsMenuReveal(step, true)).toBe(false);
    expect(showsDocumentReveal(step, false)).toBe(false);
    expect(showsDocumentReveal({ ...step, readOnly: true }, true)).toBe(false);
    expect(showsDocumentReveal({ ...step, revealed: true }, true)).toBe(false);
  });

  test('legacy steps keep reveal in the actions menu', () => {
    expect(showsDocumentReveal(baseStep, true)).toBe(false);
    expect(showsMenuReveal(baseStep, true)).toBe(true);
    expect(showsMenuReveal(baseStep, false)).toBe(false);
  });
});

describe('study labels', () => {
  test('reason, outcome and mastery labels are stable', () => {
    expect(STUDY_REASON_LABELS).toEqual({
      new: 'New',
      review: 'Review',
      relearn: 'Relearn',
      diagnostic: 'Diagnostic',
    });
    expect(STUDY_OUTCOME_LABELS).toEqual({
      correct: 'Correct',
      partial: 'Partial',
      incorrect: 'Incorrect',
    });
    expect(STUDY_MASTERY_LABELS).toEqual({
      unseen: 'Unseen',
      learning: 'Learning',
      reviewing: 'Reviewing',
      mastered: 'Mastered',
    });
    expect(STUDY_OUTCOME_TONES).toEqual({
      correct: 'success',
      partial: 'warning',
      incorrect: 'danger',
    });
  });

  test('empty reasons keep distinct headings and missing references are named', () => {
    expect(Object.keys(EMPTY_NOTICE_COPY).sort()).toEqual([
      'exhausted',
      'no_concepts',
      'no_reviews',
      'nothing_due',
    ]);
    expect(EMPTY_NOTICE_COPY.no_concepts.title).toBe('No concepts yet');
    expect(EMPTY_NOTICE_COPY.no_reviews.title).toBe('No reviews due');
    expect(EMPTY_NOTICE_COPY.nothing_due.title).toBe('Nothing is due right now');
    expect(EMPTY_NOTICE_COPY.exhausted.title).toBe('No eligible items left');
    expect(NO_REFERENCE_MESSAGE).toBe('No reference provided for this concept.');
  });
});
