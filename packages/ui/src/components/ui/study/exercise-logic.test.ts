import { describe, expect, test } from 'vitest';
import type { ExerciseActivity, ExerciseItem } from '@ophinion/protocol/llm';

import {
  activeExerciseControls,
  exerciseAnsweredCount,
  exerciseCanCancel,
  exerciseCanDispute,
  exerciseCanDismiss,
  exerciseCanGuide,
  exerciseCanHint,
  exerciseCanIndependent,
  exerciseCanRate,
  exerciseCanRetry,
  exerciseCanReveal,
  exerciseCanReview,
  exerciseCanReviseReasoning,
  exerciseCanSubmitTest,
  exerciseCanTestNavigate,
  exerciseCanTransfer,
  exerciseCurrentItem,
  exerciseDocumentStep,
  exerciseItemAnswered,
  exerciseItemStatus,
  exercisePreviousItems,
  exerciseReviewIndexes,
  exerciseReviewProgress,
  exerciseSelectionEditable,
  exerciseSummaryCounts,
  exerciseSummaryPromptLine,
  exerciseUnansweredCount,
  isActiveExerciseStage,
} from './exercise-logic';
import type { ExerciseControls, StudyStep } from './types';

function item(overrides: Partial<ExerciseItem> = {}): ExerciseItem {
  return {
    questionId: 'q1',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop',
    mode: 'recall',
    format: 'choice',
    origin: 'manual',
    repeat: false,
    document: {
      version: 1,
      occurrenceId: 'occ-1',
      blocks: [{ id: 'prompt', kind: 'markdown', text: 'Predict the order.' }],
    },
    reasoning: ['Why?'],
    reasons: [],
    assistance: 'none',
    ...overrides,
  };
}

function activity(overrides: Partial<ExerciseActivity> = {}): ExerciseActivity {
  return {
    kind: 'practice',
    stage: 'answer',
    items: [item()],
    index: 0,
    part: 0,
    ...overrides,
  };
}

const step: StudyStep = {
  id: 'step-1',
  sessionId: 'session-1',
  conceptId: 'concept-1',
  conceptVersion: 'v1',
  title: 'Event loop practice',
  topic: 'JavaScript',
  prompt: 'Event loop practice',
  mode: 'recall',
  reason: 'new',
  phase: 'awaiting_answer',
  revision: 4,
  revealed: false,
  exercise: activity(),
};

const controls: ExerciseControls = {
  stepId: 'step-1',
  revision: 4,
  busy: false,
  widgets: [],
  selection: [],
  onSelect: () => undefined,
  onMove: () => undefined,
};

describe('exercise activity control ownership', () => {
  test('live controls require an interactive, matching active step revision', () => {
    expect(activeExerciseControls(step, true, controls)).toBe(controls);
    expect(activeExerciseControls(step, false, controls)).toBeUndefined();
    expect(activeExerciseControls({ ...step, readOnly: true }, true, controls)).toBeUndefined();
    expect(activeExerciseControls({ ...step, revision: 5 }, true, controls)).toBeUndefined();
    expect(activeExerciseControls(step, true, { ...controls, stepId: 'step-2' })).toBeUndefined();
    expect(activeExerciseControls(step, true, undefined)).toBeUndefined();
    expect(
      activeExerciseControls({ ...step, exercise: undefined }, true, controls),
    ).toBeUndefined();
  });

  test('finished and cancelled stages have no live controls but stay renderable', () => {
    expect(isActiveExerciseStage('worked')).toBe(true);
    expect(isActiveExerciseStage('review')).toBe(true);
    expect(isActiveExerciseStage('finished')).toBe(false);
    expect(isActiveExerciseStage('cancelled')).toBe(false);
    for (const stage of ['finished', 'cancelled'] as const) {
      const done = { ...step, exercise: activity({ stage }) };
      expect(activeExerciseControls(done, true, controls)).toBeUndefined();
    }
  });
});

describe('exercise item answer and summary rules', () => {
  test('submitted answer or selection marks an item answered only with required reasoning', () => {
    expect(exerciseItemAnswered(item())).toBe(false);
    expect(exerciseItemAnswered(item({ answer: '   ', reasons: ['because'] }))).toBe(false);
    expect(exerciseItemAnswered(item({ answer: 'log n' }))).toBe(false);
    expect(exerciseItemAnswered(item({ answer: 'log n', reasons: ['   '] }))).toBe(false);
    expect(exerciseItemAnswered(item({ answer: 'log n', reasons: ['because'] }))).toBe(true);
    expect(exerciseItemAnswered(item({ selection: ['opt-1'] }))).toBe(false);
    expect(exerciseItemAnswered(item({ selection: ['opt-1'], reasons: ['because'] }))).toBe(true);
    expect(exerciseItemAnswered(item({ reasoning: [], reasons: [], answer: 'log n' }))).toBe(true);
    expect(
      exerciseItemAnswered(
        item({
          reasoning: ['Why?', 'How?'],
          reasons: ['because'],
          answer: 'log n',
        }),
      ),
    ).toBe(false);
  });

  test('incomplete reasoning keeps items unanswered in counts and reviews', () => {
    const items = [
      item({ questionId: 'a', answer: 'x', reasons: ['because'] }),
      item({ questionId: 'b', selection: ['opt-1'], reasons: [] }),
      item({
        questionId: 'c',
        answer: 'y',
        reasoning: ['Why?', 'How?'],
        reasons: ['because'],
      }),
    ];
    expect(exerciseAnsweredCount(items)).toBe(1);
    expect(exerciseUnansweredCount(items)).toBe(2);
    expect(exerciseSummaryCounts(items)).toEqual({
      answered: 1,
      unanswered: 2,
      correct: 0,
      incorrect: 0,
      pending: 1,
      unavailable: 0,
    });
    expect(exerciseReviewIndexes(items)).toEqual([0]);
    expect(exerciseItemStatus(items[1]!)).toBe('unanswered');
  });

  test('answered counts and summary verdicts separate unanswered and pending', () => {
    const items = [
      item({
        questionId: 'a',
        answer: 'x',
        reasons: ['because'],
        feedback: { verdict: 'correct' },
      }),
      item({
        questionId: 'b',
        selection: ['opt-1'],
        reasons: ['because'],
        feedback: { verdict: 'incorrect' },
      }),
      item({ questionId: 'c', answer: 'y', reasons: ['because'] }),
      item({
        questionId: 'd',
        answer: 'z',
        reasons: ['because'],
        feedback: { verdict: 'unavailable' },
      }),
      item({ questionId: 'e' }),
      item({ questionId: 'f' }),
    ];
    expect(exerciseAnsweredCount(items)).toBe(4);
    expect(exerciseUnansweredCount(items)).toBe(2);
    expect(exerciseSummaryCounts(items)).toEqual({
      answered: 4,
      unanswered: 2,
      correct: 1,
      incorrect: 1,
      pending: 1,
      unavailable: 1,
    });
    expect(exerciseItemStatus(items[0]!)).toBe('correct');
    expect(exerciseItemStatus(items[2]!)).toBe('pending');
    expect(exerciseItemStatus(items[3]!)).toBe('unavailable');
    expect(exerciseItemStatus(items[4]!)).toBe('unanswered');
  });

  test('current item resolves only a valid zero-based index', () => {
    const items = [item({ questionId: 'a' }), item({ questionId: 'b' })];
    expect(exerciseCurrentItem(activity({ items, index: 1 }))?.questionId).toBe('b');
    expect(exerciseCurrentItem(activity({ items, index: 2 }))).toBeUndefined();
  });

  test('summary prompt line extracts the first readable bounded text line', () => {
    const withMarkdown = item({
      document: {
        version: 1,
        occurrenceId: 'occ-summary',
        blocks: [
          { id: 'prompt', kind: 'markdown', text: '\n# Explain the order\nSecond line' },
          { id: 'answer', kind: 'answer', label: 'Your answer' },
        ],
      },
    });
    expect(exerciseSummaryPromptLine(withMarkdown)).toBe('Explain the order');

    const withFence = item({
      document: {
        version: 1,
        occurrenceId: 'occ-code',
        blocks: [{ id: 'prompt', kind: 'markdown', text: '```js\nconst order = 1;\n```' }],
      },
    });
    expect(exerciseSummaryPromptLine(withFence)).toBe('const order = 1;');

    const withChoice = item({
      document: {
        version: 1,
        occurrenceId: 'occ-choice',
        blocks: [
          { id: 'prompt', kind: 'markdown', text: '   \n```\n```' },
          {
            id: 'choice',
            kind: 'choice',
            label: 'Choose the earliest callback',
            options: [
              { id: 'a', label: 'first' },
              { id: 'b', label: 'second' },
            ],
          },
        ],
      },
    });
    expect(exerciseSummaryPromptLine(withChoice)).toBe('Choose the earliest callback');

    const longLine = 'a'.repeat(200);
    const bounded = exerciseSummaryPromptLine(
      item({
        document: {
          version: 1,
          occurrenceId: 'occ-long',
          blocks: [{ id: 'prompt', kind: 'markdown', text: longLine }],
        },
      }),
    );
    expect(bounded).toHaveLength(120);
    expect(bounded.endsWith('…')).toBe(true);
    expect(exerciseSummaryPromptLine(withChoice, 10)).toBe('Choose th…');

    const empty = item({
      document: { version: 1, occurrenceId: 'occ-empty', blocks: [] },
    });
    expect(exerciseSummaryPromptLine(empty)).toBe('');
  });
});

describe('practice transfer and test review indexing', () => {
  test('previous work includes only practice items before the current index', () => {
    const items = [item({ questionId: 'a' }), item({ questionId: 'b' }), item({ questionId: 'c' })];
    expect(exercisePreviousItems(activity({ items, index: 2 }))).toEqual(items.slice(0, 2));
    expect(exercisePreviousItems(activity({ items, index: 0 }))).toEqual([]);
    expect(exercisePreviousItems(activity({ kind: 'test', items, index: 2 }))).toEqual([]);
  });

  test('review advances only through answered items and reports ordinal progress', () => {
    const items = [
      item({ questionId: 'a', answer: 'x', reasons: ['because'] }),
      item({ questionId: 'b' }),
      item({ questionId: 'c', selection: ['opt-1'], reasons: ['because'] }),
    ];
    expect(exerciseReviewIndexes(items)).toEqual([0, 2]);
    expect(exerciseReviewProgress(activity({ items, index: 2 }))).toEqual({
      position: 2,
      total: 2,
    });
    expect(exerciseReviewProgress(activity({ items, index: 1 }))).toBeNull();
    expect(exerciseReviewProgress(activity({ items: [item()], index: 0 }))).toBeNull();
  });
});

describe('exercise stage action availability', () => {
  test('tests never offer hints, reveals, guidance, retry or transfer', () => {
    for (const stage of [
      'worked',
      'scaffold',
      'answer',
      'reasoning',
      'feedback',
      'summary',
      'review',
      'finished',
      'cancelled',
    ] as const) {
      const testActivity = activity({ kind: 'test', stage });
      const current = item();
      expect(exerciseCanHint(testActivity, current)).toBe(false);
      expect(exerciseCanReveal(testActivity, current)).toBe(false);
      expect(exerciseCanGuide(testActivity)).toBe(false);
      expect(exerciseCanIndependent(testActivity)).toBe(false);
      expect(exerciseCanRetry(testActivity, current)).toBe(false);
      expect(exerciseCanTransfer(testActivity, current)).toBe(false);
    }
  });

  test('practice guidance moves follow worked and scaffold stages', () => {
    const current = item();
    expect(exerciseCanGuide(activity({ stage: 'worked' }))).toBe(true);
    expect(exerciseCanGuide(activity({ stage: 'scaffold' }))).toBe(false);
    expect(exerciseCanIndependent(activity({ stage: 'worked' }))).toBe(true);
    expect(exerciseCanIndependent(activity({ stage: 'scaffold' }))).toBe(true);
    expect(exerciseCanIndependent(activity({ stage: 'answer' }))).toBe(false);
    expect(exerciseCanHint(activity({ stage: 'answer' }), current)).toBe(true);
    expect(exerciseCanHint(activity({ stage: 'reasoning' }), current)).toBe(true);
    expect(exerciseCanHint(activity({ stage: 'answer' }), item({ assistance: 'scaffold' }))).toBe(
      false,
    );
    expect(exerciseCanHint(activity({ stage: 'answer' }), item({ assistance: 'revealed' }))).toBe(
      false,
    );
    expect(exerciseCanReveal(activity({ stage: 'worked' }), current)).toBe(true);
    expect(exerciseCanReveal(activity({ stage: 'answer' }), item({ assistance: 'revealed' }))).toBe(
      false,
    );
    expect(exerciseCanReveal(activity({ stage: 'feedback' }), current)).toBe(false);
  });

  test('feedback and review rate/dismiss/dispute rules ignore rated or dismissed items', () => {
    const practiceFeedback = activity({ stage: 'feedback' });
    const testReview = activity({ kind: 'test', stage: 'review' });
    const current = item({ answer: 'x', reasons: ['because'] });
    expect(exerciseCanRate(practiceFeedback, current)).toBe(true);
    expect(exerciseCanDispute(practiceFeedback, current)).toBe(true);
    expect(exerciseCanDismiss(practiceFeedback, current)).toBe(true);
    expect(exerciseCanRetry(practiceFeedback, current)).toBe(true);
    expect(exerciseCanTransfer(practiceFeedback, current)).toBe(true);
    expect(exerciseCanRate(testReview, current)).toBe(true);
    expect(exerciseCanDispute(testReview, current)).toBe(true);
    expect(exerciseCanDismiss(testReview, current)).toBe(true);
    expect(exerciseCanRetry(testReview, current)).toBe(false);
    expect(exerciseCanTransfer(testReview, current)).toBe(false);
    expect(exerciseCanRate(practiceFeedback, item({ rating: 'correct' }))).toBe(false);
    expect(exerciseCanRate(practiceFeedback, item())).toBe(false);
    expect(exerciseCanRate(testReview, item())).toBe(false);
    expect(exerciseCanRetry(practiceFeedback, item({ rating: 'correct' }))).toBe(false);
    expect(exerciseCanDispute(practiceFeedback, item({ dismissed: true }))).toBe(false);
    expect(exerciseCanDismiss(practiceFeedback, item({ dismissed: true }))).toBe(false);
    expect(exerciseCanDispute(activity({ stage: 'answer' }), current)).toBe(false);
  });

  test('cancel, review and test navigation follow active stages only', () => {
    expect(exerciseCanCancel(activity({ stage: 'worked' }))).toBe(true);
    expect(exerciseCanCancel(activity({ stage: 'reasoning' }))).toBe(true);
    expect(exerciseCanCancel(activity({ stage: 'feedback' }))).toBe(false);
    expect(exerciseCanCancel(activity({ kind: 'test', stage: 'answer' }))).toBe(true);
    expect(exerciseCanCancel(activity({ kind: 'test', stage: 'reasoning' }))).toBe(true);
    expect(exerciseCanCancel(activity({ kind: 'test', stage: 'summary' }))).toBe(false);
    expect(exerciseCanCancel(activity({ kind: 'test', stage: 'review' }))).toBe(false);
    expect(exerciseCanReview(activity({ kind: 'test', stage: 'summary' }))).toBe(true);
    expect(exerciseCanReview(activity({ kind: 'practice', stage: 'summary' }))).toBe(false);
    expect(exerciseCanTestNavigate(activity({ kind: 'test', stage: 'answer' }))).toBe(true);
    expect(exerciseCanTestNavigate(activity({ kind: 'test', stage: 'reasoning' }))).toBe(true);
    expect(exerciseCanTestNavigate(activity({ kind: 'test', stage: 'summary' }))).toBe(false);
    expect(exerciseCanTestNavigate(activity({ kind: 'practice', stage: 'answer' }))).toBe(false);
    expect(exerciseCanSubmitTest(activity({ kind: 'test', stage: 'reasoning' }))).toBe(true);
  });

  test('reasoning revision follows practice feedback, reasoning and submitted test answers', () => {
    const answered = item({
      reasoning: ['Why?', 'How?'],
      reasons: ['first', 'second'],
      answer: 'x',
      selection: ['opt-1'],
    });
    expect(exerciseCanReviseReasoning(activity({ stage: 'feedback' }), answered, 0, controls)).toBe(
      true,
    );
    expect(exerciseCanReviseReasoning(activity({ stage: 'feedback' }), answered, 1, controls)).toBe(
      true,
    );
    expect(
      exerciseCanReviseReasoning(
        activity({ stage: 'feedback' }),
        item({ reasons: ['first'] }),
        1,
        controls,
      ),
    ).toBe(false);
    expect(
      exerciseCanReviseReasoning(activity({ stage: 'reasoning', part: 1 }), answered, 0, controls),
    ).toBe(true);
    expect(
      exerciseCanReviseReasoning(activity({ stage: 'reasoning', part: 1 }), answered, 1, controls),
    ).toBe(false);
    expect(exerciseCanReviseReasoning(activity({ stage: 'answer' }), answered, 0, controls)).toBe(
      false,
    );
    expect(
      exerciseCanReviseReasoning(
        activity({ kind: 'test', stage: 'answer' }),
        answered,
        0,
        controls,
      ),
    ).toBe(true);
    expect(
      exerciseCanReviseReasoning(
        activity({ kind: 'test', stage: 'reasoning', part: 1 }),
        answered,
        0,
        controls,
      ),
    ).toBe(true);
    expect(
      exerciseCanReviseReasoning(
        activity({ kind: 'test', stage: 'review' }),
        answered,
        0,
        controls,
      ),
    ).toBe(false);
    expect(
      exerciseCanReviseReasoning(
        activity({ kind: 'test', stage: 'summary' }),
        answered,
        0,
        controls,
      ),
    ).toBe(false);
    expect(
      exerciseCanReviseReasoning(
        activity({ kind: 'test', stage: 'finished' }),
        answered,
        0,
        controls,
      ),
    ).toBe(false);
    expect(
      exerciseCanReviseReasoning(activity({ stage: 'feedback' }), answered, 0, undefined),
    ).toBe(false);
  });

  test('selection editing exists only during answer with live controls', () => {
    expect(exerciseSelectionEditable(activity({ stage: 'answer' }), controls)).toBe(true);
    expect(exerciseSelectionEditable(activity({ stage: 'reasoning' }), controls)).toBe(false);
    expect(exerciseSelectionEditable(activity({ stage: 'review' }), controls)).toBe(false);
    expect(exerciseSelectionEditable(activity({ stage: 'answer' }), undefined)).toBe(false);
  });
});

describe('synthetic item document step', () => {
  test('pins document interaction to the item revision and saved selection without exercises', () => {
    const saved = item({
      questionId: 'q9',
      questionRevision: 3,
      selection: ['opt-b'],
      answer: 'b',
    });
    const synthetic = exerciseDocumentStep(step, saved);
    expect(synthetic.id).toBe('step-1:exercise:q9:3');
    expect(synthetic.revision).toBe(3);
    expect(synthetic.selection).toEqual(['opt-b']);
    expect(synthetic.answer).toBe('b');
    expect(synthetic.exercise).toBeUndefined();
    expect(synthetic.tutorRequest).toBeUndefined();
    expect(synthetic.revealed).toBe(false);
  });
});
