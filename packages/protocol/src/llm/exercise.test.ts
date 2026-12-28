import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  EXERCISE_ANSWER_MAX_LENGTH,
  EXERCISE_BANK_LIST_MAX,
  EXERCISE_REASONING_MAX,
  EXERCISE_REASON_MAX_LENGTH,
  EXERCISE_REFERENCE_MAX_LENGTH,
  EXERCISE_SOURCE_MAX_LENGTH,
  ExerciseActionSchema,
  ExerciseActivitySchema,
  ExerciseDraftSchema,
  ExerciseFeedbackSchema,
  ExerciseItemSchema,
  ExerciseJobSchema,
  ExerciseMoveSchema,
  ExercisePinSchema,
  ExercisePreviewSchema,
  ExerciseResultSchema,
  ExerciseSummarySchema,
  StudyStepSchema,
} from './index.js';
import * as llmIndex from './index.js';
import type {
  ExerciseAction,
  ExerciseActivity,
  ExerciseDraft,
  ExerciseFeedback,
  ExerciseItem,
  ExerciseJob,
  ExerciseMove,
  ExercisePin,
  ExercisePreview,
  ExerciseResult,
  ExerciseSummary,
} from './exercise.js';
import type { StudyStep } from './descriptor.js';
import type { LearningDocument } from './learning-document.js';
import type {
  ExerciseEvidence as LearningExerciseEvidence,
  ExerciseFormat as LearningExerciseFormat,
} from '../learning/descriptor.js';

const now = '2026-12-29T00:00:00.000Z';

const choiceDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occ-choice',
  blocks: [
    { id: 'md-1', kind: 'markdown', text: 'Which callback runs first?' },
    {
      id: 'choice-1',
      kind: 'choice',
      label: 'Choose one',
      options: [
        { id: 'opt-a', label: 'Microtask' },
        { id: 'opt-b', label: 'Timer callback' },
      ],
    },
    { id: 'submit-1', kind: 'submit' },
  ],
};

const orderingDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occ-ordering',
  blocks: [
    { id: 'md-1', kind: 'markdown', text: 'Order the steps.' },
    {
      id: 'ordering-1',
      kind: 'ordering',
      label: 'Order the steps',
      options: [
        { id: 'opt-a', label: 'First' },
        { id: 'opt-b', label: 'Second' },
      ],
      widget: { owner: 'core', name: 'Ordering', version: 1 },
    },
    { id: 'submit-1', kind: 'submit' },
  ],
};

const answerDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occ-answer',
  blocks: [
    { id: 'md-1', kind: 'markdown', text: 'Explain the event loop.' },
    { id: 'answer-1', kind: 'answer', label: 'Your explanation' },
    { id: 'submit-1', kind: 'submit' },
  ],
};

function answerDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'answer',
    prompt: 'Explain the event loop.',
    reference: 'Microtasks drain after each task.',
    ...overrides,
  };
}

function choiceDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'choice',
    prompt: 'Which callback runs first?',
    options: ['Microtask', 'Timer callback'],
    key: [1],
    reference: 'Microtasks drain at the end of the task.',
    ...overrides,
  };
}

function multiDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'multiChoice',
    prompt: 'Pick every synchronous call.',
    options: ['A', 'B', 'C'],
    key: [1, 3],
    reference: 'A and C run synchronously.',
    ...overrides,
  };
}

function orderingDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'ordering',
    prompt: 'Order the phases.',
    options: ['A', 'B', 'C'],
    key: [3, 1, 2],
    reference: 'C, A, B.',
    ...overrides,
  };
}

function choiceItem(overrides: Partial<ExerciseItem> = {}): ExerciseItem {
  return {
    questionId: 'q-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop order',
    mode: 'recall',
    format: 'choice',
    origin: 'manual',
    repeat: false,
    document: choiceDocument,
    reasoning: [],
    reasons: [],
    assistance: 'none',
    ...overrides,
  };
}

function activity(overrides: Partial<ExerciseActivity> = {}): ExerciseActivity {
  return {
    kind: 'practice',
    stage: 'answer',
    items: [choiceItem()],
    index: 0,
    part: 0,
    ...overrides,
  };
}

function studyStep(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop order',
    topic: 'javascript',
    prompt: 'Practice',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    exercise: activity(),
    ...overrides,
  };
}

function summary(overrides: Partial<ExerciseSummary> = {}): ExerciseSummary {
  return {
    questionId: 'q-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'choice',
    prompt: 'Which callback runs first?',
    origin: 'manual',
    status: 'approved',
    exposed: false,
    ...overrides,
  };
}

describe('exercise contract exports and types', () => {
  test('llm index exports every exercise type schema and bound', () => {
    expectTypeOf<ExercisePin>().toMatchTypeOf<{ questionId: string; questionRevision: number }>();
    expectTypeOf<ExerciseDraft['mode']>().toEqualTypeOf<
      'recall' | 'diagnostic' | 'explain' | 'code_reading'
    >();
    expectTypeOf<ExerciseItem['format']>().toEqualTypeOf<LearningExerciseFormat>();
    expectTypeOf<ExerciseFeedback['verdict']>().toEqualTypeOf<
      'correct' | 'incorrect' | 'pending' | 'unavailable'
    >();
    expectTypeOf<ExerciseActivity['stage']>().toEqualTypeOf<
      | 'worked'
      | 'scaffold'
      | 'answer'
      | 'reasoning'
      | 'feedback'
      | 'summary'
      | 'review'
      | 'finished'
      | 'cancelled'
    >();
    expectTypeOf<StudyStep['exercise']>().toEqualTypeOf<ExerciseActivity | undefined>();
    expectTypeOf<LearningExerciseEvidence['format']>().toEqualTypeOf<ExerciseItem['format']>();
    for (const schema of [
      llmIndex.ExercisePinSchema,
      llmIndex.ExerciseDraftSchema,
      llmIndex.ExerciseSummarySchema,
      llmIndex.ExercisePreviewSchema,
      llmIndex.ExerciseItemSchema,
      llmIndex.ExerciseFeedbackSchema,
      llmIndex.ExerciseActivitySchema,
      llmIndex.ExerciseJobSchema,
      llmIndex.ExerciseMoveSchema,
      llmIndex.ExerciseActionSchema,
      llmIndex.ExerciseResultSchema,
    ]) {
      expect(schema).toBeDefined();
    }
    expect(ExercisePinSchema.parse({ questionId: 'q-1', questionRevision: 1 })).toEqual({
      questionId: 'q-1',
      questionRevision: 1,
    });
  });
});

describe('exercise draft validation', () => {
  test('accepts each format and round-trips optional fields', () => {
    const drafts: ExerciseDraft[] = [
      answerDraft({
        reasoning: ['Why?', 'When?'],
        hint: 'Think about queues.',
        worked: 'A worked example.',
        scaffold: 'A partial step.',
        source: 'Interview notes, 2024',
      }),
      choiceDraft(),
      multiDraft(),
      orderingDraft(),
      answerDraft({
        prompt:
          'Predict output.\n\n```js\n<script>alert(1)</script>\n```\n\nInline `<img onerror=x>` and [docs](https://example.com/docs).',
      }),
    ];
    for (const draft of drafts) {
      expect(ExerciseDraftSchema.parse(draft)).toEqual(draft);
    }
  });

  test('rejects invalid bounds, keys, options and extra fields', () => {
    const invalid: unknown[] = [
      answerDraft({ options: ['A', 'B'] }),
      answerDraft({ key: [1] }),
      choiceDraft({ options: ['Only one'] }),
      choiceDraft({ options: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'] }),
      choiceDraft({ options: ['A'] }),
      choiceDraft({ options: ['Same', ' Same '] }),
      choiceDraft({ options: ['A', 'b'.repeat(201)] }),
      choiceDraft({ options: ['A', '   '] }),
      choiceDraft({ key: [1, 2] }),
      choiceDraft({ key: [0] }),
      choiceDraft({ key: [3] }),
      choiceDraft({ key: [] }),
      multiDraft({ key: [] }),
      multiDraft({ key: [1, 1] }),
      multiDraft({ key: [4] }),
      orderingDraft({ key: [1, 2] }),
      orderingDraft({ key: [1, 1, 2] }),
      orderingDraft({ key: [4, 1, 2] }),
      choiceDraft({ reference: '' }),
      choiceDraft({ reference: 'r'.repeat(EXERCISE_REFERENCE_MAX_LENGTH + 1) }),
      choiceDraft({ prompt: '' }),
      choiceDraft({ prompt: 'p'.repeat(4097) }),
      choiceDraft({ reasoning: [] }),
      choiceDraft({ reasoning: ['a', 'b', 'c', 'd'] }),
      choiceDraft({ reasoning: ['   '] }),
      choiceDraft({ reasoning: ['r'.repeat(301)] }),
      choiceDraft({ hint: 'h'.repeat(1025) }),
      choiceDraft({ worked: 'w'.repeat(1025) }),
      choiceDraft({ scaffold: 's'.repeat(1025) }),
      choiceDraft({ source: 's'.repeat(EXERCISE_SOURCE_MAX_LENGTH + 1) }),
      choiceDraft({ mode: 'quiz' as never }),
      choiceDraft({ format: 'matching' as never }),
      { ...choiceDraft(), extra: true },
      null,
    ];
    for (const draft of invalid) {
      expect(ExerciseDraftSchema.safeParse(draft).success, JSON.stringify(draft)).toBe(false);
    }
  });

  test('rejects raw markup, scripts, handlers and unsafe links outside inert code', () => {
    const invalidPrompts = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '</b>',
      '<!-- hidden -->',
      '&#60;script&#62;alert(1)&#60;/script&#62;',
      'Click onclick=alert(1)',
      '[bad](javascript:alert(1))',
      '[bad](http://example.com)',
      '[bad](file:///etc/passwd)',
      '[bad](relative/path)',
      '[bad](https://example.com "title"',
      '[bad]: data:text/html,boom',
      'text javascript:alert(1)',
    ];
    for (const prompt of invalidPrompts) {
      expect(ExerciseDraftSchema.safeParse(choiceDraft({ prompt })).success, prompt).toBe(false);
    }
    expect(
      ExerciseDraftSchema.safeParse(
        choiceDraft({
          prompt: 'Compare a < b and [notes](https://example.com/notes).',
        }),
      ).success,
    ).toBe(true);
  });
});

describe('exercise summary, preview, feedback and job validation', () => {
  test('sourced items require a source locator and unknown fields are rejected', () => {
    expect(ExerciseSummarySchema.parse(summary({ origin: 'sourced', source: 'Book 1' }))).toEqual(
      summary({ origin: 'sourced', source: 'Book 1' }),
    );
    expect(ExerciseSummarySchema.safeParse(summary({ origin: 'sourced' })).success).toBe(false);
    expect(
      ExerciseSummarySchema.safeParse({
        ...summary(),
        key: [1],
      }).success,
    ).toBe(false);
    const preview: ExercisePreview = {
      ...summary(),
      draft: choiceDraft(),
    };
    expect(ExercisePreviewSchema.parse(preview)).toEqual(preview);
    expect(
      ExercisePreviewSchema.safeParse({ ...summary(), draft: choiceDraft({ key: [2] }) }).success,
    ).toBe(true);
    expect(
      ExercisePreviewSchema.safeParse({ ...summary(), draft: { ...choiceDraft(), extra: true } })
        .success,
    ).toBe(false);
  });

  test('feedback allows references on released and pending verdicts but not unavailable', () => {
    const valid: ExerciseFeedback[] = [
      { verdict: 'correct', reference: 'Reference', detail: 'Good.' },
      { verdict: 'incorrect', reference: 'Reference' },
      { verdict: 'pending', reference: 'Reference mirrored for review' },
      { verdict: 'unavailable' },
    ];
    for (const feedback of valid) {
      expect(ExerciseFeedbackSchema.parse(feedback)).toEqual(feedback);
    }
    expect(
      ExerciseFeedbackSchema.safeParse({ verdict: 'unavailable', reference: 'Reference' }).success,
    ).toBe(false);
    expect(
      ExerciseFeedbackSchema.safeParse({ verdict: 'correct', detail: 'd'.repeat(2049) }).success,
    ).toBe(false);
    expect(
      ExerciseFeedbackSchema.safeParse({ verdict: 'correct', reference: '<b>raw</b>' }).success,
    ).toBe(false);
  });

  test('jobs are bounded and one-off jobs carry at most one pin', () => {
    const job: ExerciseJob = {
      jobId: 'job-1',
      status: 'ready',
      pins: [{ questionId: 'q-1', questionRevision: 1 }],
      oneOff: true,
      notice: 'Ready',
    };
    expect(ExerciseJobSchema.parse(job)).toEqual(job);
    for (const status of ['queued', 'running', 'ready', 'failed', 'cancelled'] as const) {
      expect(ExerciseJobSchema.parse({ ...job, status, pins: undefined }).status).toBe(status);
    }
    expect(
      ExerciseJobSchema.safeParse({
        ...job,
        pins: [
          { questionId: 'q-1', questionRevision: 1 },
          { questionId: 'q-2', questionRevision: 1 },
        ],
      }).success,
    ).toBe(false);
    expect(
      ExerciseJobSchema.safeParse({
        ...job,
        pins: [
          { questionId: 'q-1', questionRevision: 1 },
          { questionId: 'q-2', questionRevision: 1 },
          { questionId: 'q-3', questionRevision: 1 },
          { questionId: 'q-4', questionRevision: 1 },
          { questionId: 'q-5', questionRevision: 1 },
        ],
      }).success,
    ).toBe(false);
    expect(ExerciseJobSchema.safeParse({ ...job, notice: 'n'.repeat(1025) }).success).toBe(false);
    expect(ExerciseJobSchema.safeParse({ ...job, jobId: '  ' }).success).toBe(false);
  });
});

describe('exercise item validation', () => {
  test('validates selections against the pinned document and answer caps', () => {
    const selected = choiceItem({ selection: ['opt-a'], answer: '1. Microtask' });
    expect(ExerciseItemSchema.parse(selected)).toEqual(selected);
    expect(ExerciseItemSchema.parse(choiceItem({ selection: ['opt-a'] })).selection).toEqual([
      'opt-a',
    ]);
    const answerItem = choiceItem({
      format: 'answer',
      document: answerDocument,
      answer: 'a'.repeat(EXERCISE_ANSWER_MAX_LENGTH),
    });
    expect(ExerciseItemSchema.parse(answerItem)).toEqual(answerItem);

    const invalid: unknown[] = [
      choiceItem({ selection: ['opt-unknown'] }),
      choiceItem({ selection: ['opt-a', 'opt-a'] }),
      choiceItem({ selection: [] }),
      choiceItem({ selection: ['opt-a'], answer: 'wrong derived answer' }),
      choiceItem({ format: 'answer', document: choiceDocument, selection: ['opt-a'] }),
      choiceItem({ format: 'answer', document: answerDocument, selection: ['opt-a'] }),
      choiceItem({ format: 'choice', document: orderingDocument, selection: ['opt-a'] }),
      choiceItem({
        format: 'answer',
        document: answerDocument,
        answer: 'a'.repeat(EXERCISE_ANSWER_MAX_LENGTH + 1),
      }),
      choiceItem({
        selection: [
          'opt-a',
          'opt-b',
          'opt-c',
          'opt-d',
          'opt-e',
          'opt-f',
          'opt-g',
          'opt-h',
          'opt-i',
        ],
      }),
      { ...choiceItem(), key: [1] },
      { ...choiceItem(), reference: 'Hidden solution' },
      { ...choiceItem(), draft: choiceDraft() },
    ];
    for (const item of invalid) {
      expect(ExerciseItemSchema.safeParse(item).success, JSON.stringify(item)).toBe(false);
    }
  });

  test('rejects unsafe document markup and validates text bounds', () => {
    const unsafeDocument: LearningDocument = {
      version: 1,
      occurrenceId: 'occ-unsafe',
      blocks: [{ id: 'md-1', kind: 'markdown', text: '<script>alert(1)</script>' }],
    };
    expect(ExerciseItemSchema.safeParse(choiceItem({ document: unsafeDocument })).success).toBe(
      false,
    );
    const inertDocument: LearningDocument = {
      version: 1,
      occurrenceId: 'occ-inert',
      blocks: [
        {
          id: 'md-1',
          kind: 'markdown',
          text: 'Inert code:\n\n```html\n<script>alert(1)</script>\n```',
        },
      ],
    };
    expect(ExerciseItemSchema.safeParse(choiceItem({ document: inertDocument })).success).toBe(
      true,
    );
    expect(ExerciseItemSchema.parse(choiceItem({ origin: 'sourced' })).source).toBeUndefined();
    expect(ExerciseItemSchema.safeParse(choiceItem({ reasoning: ['r'.repeat(301)] })).success).toBe(
      false,
    );
    expect(
      ExerciseItemSchema.safeParse(choiceItem({ reasoning: ['a', 'b', 'c', 'd'] })).success,
    ).toBe(false);
    expect(
      ExerciseItemSchema.safeParse(
        choiceItem({ reasons: ['r'.repeat(EXERCISE_REASON_MAX_LENGTH + 1)] }),
      ).success,
    ).toBe(false);
    expect(ExerciseItemSchema.safeParse(choiceItem({ reasons: ['   '] })).success).toBe(false);
    expect(
      ExerciseItemSchema.safeParse(choiceItem({ assistance: 'scripted' as never })).success,
    ).toBe(false);
  });
});

describe('exercise activity validation', () => {
  test('bounds items, index and reasoning position', () => {
    expect(ExerciseActivitySchema.parse(activity())).toEqual(activity());
    const items = Array.from({ length: 8 }, (_, index) =>
      choiceItem({ questionId: `q-${index + 1}` }),
    );
    expect(ExerciseActivitySchema.safeParse(activity({ items, index: 7 })).success).toBe(true);
    expect(ExerciseActivitySchema.safeParse(activity({ items: [] })).success).toBe(false);
    expect(
      ExerciseActivitySchema.safeParse(
        activity({ items: [...items, choiceItem({ questionId: 'q-9' })], index: 0 }),
      ).success,
    ).toBe(false);
    expect(ExerciseActivitySchema.safeParse(activity({ index: 1 })).success).toBe(false);
    expect(ExerciseActivitySchema.safeParse(activity({ index: -1 })).success).toBe(false);
    expect(ExerciseActivitySchema.safeParse(activity({ part: -1 })).success).toBe(false);
    expect(
      ExerciseActivitySchema.safeParse(activity({ part: EXERCISE_REASONING_MAX + 1 })).success,
    ).toBe(false);
    const reasonedItems = [choiceItem({ reasoning: ['Why?', 'When?'] })];
    expect(
      ExerciseActivitySchema.safeParse(activity({ items: reasonedItems, part: 2 })).success,
    ).toBe(true);
    expect(
      ExerciseActivitySchema.safeParse(
        activity({ items: reasonedItems, part: EXERCISE_REASONING_MAX }),
      ).success,
    ).toBe(true);
    expect(ExerciseActivitySchema.safeParse(activity({ modeOwner: 'owner' })).success).toBe(true);
  });

  test('withholds test feedback, ratings, assistance, hints and scaffolds before submission', () => {
    const testItem = choiceItem({ selection: ['opt-a'] });
    expect(
      ExerciseActivitySchema.parse(activity({ kind: 'test', stage: 'answer', items: [testItem] })),
    ).toMatchObject({ kind: 'test', stage: 'answer' });
    for (const stage of ['answer', 'reasoning'] as const) {
      const base = activity({ kind: 'test', stage, items: [testItem] });
      expect(ExerciseActivitySchema.safeParse(base).success).toBe(true);
      expect(
        ExerciseActivitySchema.safeParse({
          ...base,
          items: [testItem, choiceItem({ questionId: 'q-2' })].slice(0, 1).map((item) => ({
            ...item,
            feedback: { verdict: 'correct', reference: 'Leak' },
          })),
        }).success,
      ).toBe(false);
      expect(
        ExerciseActivitySchema.safeParse({
          ...base,
          items: [{ ...testItem, rating: 'correct' }],
        }).success,
      ).toBe(false);
      expect(
        ExerciseActivitySchema.safeParse({
          ...base,
          items: [{ ...testItem, assistance: 'hint' }],
        }).success,
      ).toBe(false);
      expect(ExerciseActivitySchema.safeParse({ ...base, help: 'Hint text' }).success).toBe(false);
      expect(
        ExerciseActivitySchema.safeParse({ ...base, scaffoldAnswer: 'Partial answer' }).success,
      ).toBe(false);
      expect(ExerciseActivitySchema.safeParse({ ...base, notice: 'Question 1 of 4' }).success).toBe(
        true,
      );
    }
    const reviewed = activity({
      kind: 'test',
      stage: 'review',
      items: [
        choiceItem({
          selection: ['opt-a'],
          answer: '1. Microtask',
          rating: 'correct',
          feedback: { verdict: 'correct', reference: 'Microtasks first.' },
        }),
      ],
    });
    expect(ExerciseActivitySchema.parse(reviewed)).toEqual(reviewed);
    expect(
      ExerciseActivitySchema.safeParse(
        activity({
          kind: 'test',
          stage: 'cancelled',
          items: [choiceItem({ rating: 'correct' })],
        }),
      ).success,
    ).toBe(false);
  });
});

describe('exercise study step invariants', () => {
  test('maps practice and test stages to container phases', () => {
    const valid: StudyStep[] = [
      studyStep(),
      studyStep({ exercise: activity({ stage: 'worked' }) }),
      studyStep({ exercise: activity({ stage: 'feedback' }) }),
      studyStep({
        exercise: activity({ stage: 'finished' }),
        phase: 'completed',
        answer: '1. Microtask',
        outcome: 'correct',
        revealed: true,
      }),
      studyStep({
        exercise: activity({ stage: 'finished' }),
        phase: 'completed',
        outcome: 'correct',
      }),
      studyStep({
        exercise: activity({ stage: 'cancelled' }),
        phase: 'skipped',
      }),
      studyStep({
        exercise: activity({
          kind: 'test',
          stage: 'answer',
          items: [choiceItem({ selection: ['opt-a'] })],
        }),
        phase: 'awaiting_answer',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'summary' }),
        phase: 'awaiting_answer',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'review' }),
        phase: 'awaiting_answer',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'finished' }),
        phase: 'skipped',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'cancelled' }),
        phase: 'skipped',
      }),
    ];
    for (const step of valid) {
      expect(StudyStepSchema.parse(step)).toEqual(step);
    }
  });

  test('accepts a redacted withdrawn source while preserving the confirmed outcome', () => {
    const withdrawnItem = choiceItem({
      origin: 'sourced',
      title: 'Source withdrawn',
      document: {
        version: 1,
        occurrenceId: 'occ-withdrawn',
        blocks: [{ id: 'md-1', kind: 'markdown', text: 'Source withdrawn' }],
      },
      reasoning: [],
      reasons: [],
    });
    const step = studyStep({
      phase: 'completed',
      outcome: 'correct',
      exercise: activity({ stage: 'finished', items: [withdrawnItem], part: 2 }),
    });
    expect(StudyStepSchema.parse(step)).toEqual(step);
  });

  test('rejects tutor requests, private container fields and invalid phase mappings', () => {
    const invalid: unknown[] = [
      studyStep({
        tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId: 'cfg/model' },
      }),
      studyStep({ revealed: true, reference: 'Hidden reference' }),
      studyStep({
        exercise: activity({ stage: 'finished' }),
        phase: 'awaiting_answer',
      }),
      studyStep({
        exercise: activity({ stage: 'finished' }),
        phase: 'skipped',
      }),
      studyStep({
        exercise: activity({ stage: 'finished' }),
        phase: 'completed',
      }),
      studyStep({
        exercise: activity({ stage: 'cancelled' }),
        phase: 'completed',
        outcome: 'correct',
      }),
      studyStep({
        exercise: activity({ stage: 'feedback' }),
        phase: 'completed',
        outcome: 'correct',
      }),
      studyStep({
        exercise: activity({ stage: 'answer' }),
        phase: 'skipped',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'finished' }),
        phase: 'completed',
        outcome: 'correct',
      }),
      studyStep({
        exercise: activity({ kind: 'test', stage: 'summary' }),
        phase: 'skipped',
      }),
      studyStep({
        exercise: activity({
          kind: 'test',
          stage: 'answer',
          items: [choiceItem({ selection: ['opt-a'], feedback: { verdict: 'correct' } })],
        }),
      }),
      studyStep({
        phase: 'awaiting_answer',
        answer: 'Should not be stored before submission',
      }),
    ];
    for (const step of invalid) {
      expect(StudyStepSchema.safeParse(step).success, JSON.stringify(step)).toBe(false);
    }
  });
});

describe('exercise action and result validation', () => {
  test('round-trips bank actions and move actions', () => {
    const base = { sessionId: 'session-1', operationId: 'op-1' };
    const moveBase = { ...base, stepId: 'step-1', revision: 1 };
    const actions: ExerciseAction[] = [
      { ...base, kind: 'list' },
      { ...base, kind: 'list', conceptId: 'concept-1', before: 'cursor-1' },
      { ...base, kind: 'inspect', pin: { questionId: 'q-1', questionRevision: 1 } },
      { ...base, kind: 'retire', pin: { questionId: 'q-1', questionRevision: 1 } },
      { ...base, kind: 'approve', pin: { questionId: 'q-1', questionRevision: 1 } },
      { ...base, kind: 'save', draft: choiceDraft() },
      {
        ...base,
        kind: 'save',
        draft: choiceDraft(),
        pin: { questionId: 'q-1', questionRevision: 2 },
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 4,
        oneOff: false,
        consent: true,
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 1,
        oneOff: true,
        consent: true,
      },
      { ...base, kind: 'job', jobId: 'job-1' },
      { ...base, kind: 'cancelJob', jobId: 'job-1' },
      { ...base, kind: 'start' },
      { ...base, kind: 'start', conceptId: 'concept-1', mode: 'recall', guided: true },
      {
        ...base,
        kind: 'start',
        pin: { questionId: 'q-1', questionRevision: 1 },
        repeat: true,
      },
      { ...base, kind: 'test', count: 8, conceptId: 'concept-1', repeat: true },
      { ...moveBase, kind: 'respond', answer: 'My answer' },
      { ...moveBase, kind: 'respond', answer: '', selection: ['opt-a'] },
      { ...moveBase, kind: 'navigate', index: 7 },
      { ...moveBase, kind: 'revise', part: 2 },
      { ...moveBase, kind: 'finishTest', acceptGaps: true },
      { ...moveBase, kind: 'rate', outcome: 'partial' },
      { ...moveBase, kind: 'guide' },
      { ...moveBase, kind: 'independent' },
      { ...moveBase, kind: 'hint' },
      { ...moveBase, kind: 'reveal' },
      { ...moveBase, kind: 'dispute' },
      { ...moveBase, kind: 'cancel' },
      { ...moveBase, kind: 'review' },
      { ...moveBase, kind: 'dismiss' },
      { ...moveBase, kind: 'transfer' },
      { ...moveBase, kind: 'retry' },
    ];
    for (const action of actions) {
      expect(ExerciseActionSchema.parse(action)).toEqual(action);
    }
    for (const action of actions.slice(15)) {
      expect(ExerciseMoveSchema.parse(action)).toEqual(action);
    }
    const move: ExerciseMove = { ...moveBase, kind: 'hint' };
    expect(ExerciseMoveSchema.parse(move)).toEqual(move);
  });

  test('rejects invalid actions, counts, selections and bounds', () => {
    const base = { sessionId: 'session-1', operationId: 'op-1' };
    const moveBase = { ...base, stepId: 'step-1', revision: 1 };
    const invalid: unknown[] = [
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 0,
        oneOff: false,
        consent: true,
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 5,
        oneOff: false,
        consent: true,
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 2,
        oneOff: true,
        consent: true,
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'cfg/model',
        count: 1,
        oneOff: false,
        consent: false,
      },
      {
        ...base,
        kind: 'generate',
        conceptId: 'concept-1',
        mode: 'recall',
        modelId: 'not-a-route',
        count: 1,
        oneOff: false,
        consent: true,
      },
      { ...base, kind: 'inspect', pin: { questionId: 'q-1', questionRevision: 0 } },
      { ...base, kind: 'inspect', pin: { questionId: '', questionRevision: 1 } },
      { ...base, kind: 'list', before: '' },
      { ...base, kind: 'list', before: ' '.repeat(1) },
      { ...base, kind: 'test', count: 0 },
      { ...base, kind: 'test', count: 9 },
      { ...base, kind: 'save', draft: choiceDraft({ key: [] }) },
      { ...base, kind: 'unknown' },
      { ...moveBase, kind: 'respond', answer: 'a'.repeat(EXERCISE_ANSWER_MAX_LENGTH + 1) },
      { ...moveBase, kind: 'respond', answer: '', selection: [] },
      { ...moveBase, kind: 'respond', answer: '', selection: ['a', 'a'] },
      { ...moveBase, kind: 'navigate', index: -1 },
      { ...moveBase, kind: 'navigate', index: 8 },
      { ...moveBase, kind: 'revise', part: -1 },
      { ...moveBase, kind: 'revise', part: EXERCISE_REASONING_MAX },
      { ...moveBase, kind: 'rate', outcome: 'unsure' },
      { ...moveBase, kind: 'hint', extra: true },
      { ...base, kind: 'hint' },
      { ...moveBase, stepId: '', kind: 'hint' },
      { ...moveBase, revision: -1, kind: 'hint' },
      { ...moveBase, kind: 'hint', sessionId: 'session\n' },
      { ...base, kind: 'list', operationId: 'o'.repeat(129) },
      null,
      [],
    ];
    for (const action of invalid) {
      expect(ExerciseActionSchema.safeParse(action).success, JSON.stringify(action)).toBe(false);
    }
  });

  test('bounds result lists, enforces session consistency and strict keys', () => {
    const step = studyStep();
    const session = {
      id: 'session-1',
      title: 'Session',
      modelId: 'cfg/model',
      goal: 'Goal',
      contextUsedTokens: 0,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      busy: false,
    };
    const result: ExerciseResult = {
      step,
      session,
      questions: [summary()],
      before: 'cursor-1',
      preview: { ...summary(), draft: choiceDraft() },
      notice: 'Done',
      job: { jobId: 'job-1', status: 'ready', oneOff: false },
    };
    expect(ExerciseResultSchema.parse(result)).toEqual(result);
    expect(ExerciseResultSchema.parse({})).toEqual({});

    const tooMany = Array.from({ length: EXERCISE_BANK_LIST_MAX + 1 }, (_, index) =>
      summary({ questionId: `q-${index}` }),
    );
    const invalid: unknown[] = [
      { step, session: { ...session, id: 'other' } },
      { questions: tooMany },
      { before: '' },
      { notice: 'n'.repeat(1025) },
      { extra: true },
      {
        step: studyStep({
          exercise: activity({
            kind: 'test',
            stage: 'answer',
            items: [choiceItem({ feedback: { verdict: 'correct' } })],
          }),
        }),
      },
    ];
    for (const candidate of invalid) {
      expect(ExerciseResultSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
        false,
      );
    }
  });
});
