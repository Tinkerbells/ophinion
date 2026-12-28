// New file (not derived from Paseo): edge-case tests for question bank form logic.

import { describe, expect, test } from 'vitest';
import {
  EXERCISE_GENERATION_COUNT_MAX,
  EXERCISE_GENERATION_COUNT_MIN,
  EXERCISE_OPTION_MAX_LENGTH,
  EXERCISE_PROMPT_MAX_LENGTH,
  EXERCISE_REFERENCE_MAX_LENGTH,
  EXERCISE_SOURCE_MAX_LENGTH,
  EXERCISE_TEST_COUNT_MAX,
  EXERCISE_TEST_COUNT_MIN,
  type ExercisePreview,
  type ExerciseSummary,
} from '@ophinion/protocol/llm';
import {
  EXERCISE_BANK_ERROR_FALLBACK,
  boundedExerciseNotice,
  canEditExerciseStatus,
  emptyExerciseForm,
  exerciseErrorText,
  exerciseJobStatusBadgeTone,
  exerciseJobStatusLabel,
  exerciseOriginLabel,
  exerciseRetireCopy,
  exerciseStatusBadgeTone,
  exerciseStatusLabel,
  exerciseSummaryMeta,
  formFromPreview,
  hasUnsafeAuthoringMarkup,
  mergeQuestions,
  parseGenerationCount,
  parseTestCount,
  questionPinKey,
  testScopeSummary,
  validateExerciseForm,
  type ExerciseFormState,
} from './exercise-bank-logic';

function form(overrides: Partial<ExerciseFormState> = {}): ExerciseFormState {
  return {
    ...emptyExerciseForm(),
    conceptId: 'concept-1',
    prompt: 'Explain the event loop.',
    reference: 'Macrotasks run before the next microtask checkpoint completes.',
    ...overrides,
  };
}

function summary(overrides: Partial<ExerciseSummary> = {}): ExerciseSummary {
  return {
    questionId: 'q-1',
    questionRevision: 1,
    conceptId: 'concept-1',
    mode: 'recall',
    format: 'answer',
    prompt: 'Explain the event loop.',
    origin: 'manual',
    status: 'approved',
    exposed: false,
    ...overrides,
  };
}

function preview(overrides: Partial<ExercisePreview> = {}): ExercisePreview {
  const item = summary();
  return {
    ...item,
    draft: {
      conceptId: item.conceptId,
      mode: item.mode,
      format: item.format,
      prompt: item.prompt,
      reference: 'A reference.',
    },
    ...overrides,
  };
}

describe('validateExerciseForm', () => {
  test('builds a trimmed manual answer draft without empty optional fields', () => {
    const result = validateExerciseForm(
      form({
        prompt: '  Explain the event loop.  ',
        reference: '  A reference.  ',
        options: 'ignored\nlines',
        key: '1',
        hint: '   ',
        source: '  ',
      }),
    );
    expect(result.errors).toEqual({});
    expect(result.draft).toEqual({
      conceptId: 'concept-1',
      mode: 'recall',
      format: 'answer',
      prompt: 'Explain the event loop.',
      reference: 'A reference.',
    });
  });

  test('reports all empty required fields together', () => {
    const result = validateExerciseForm(emptyExerciseForm());
    expect(result.draft).toBeNull();
    expect(result.errors).toMatchObject({
      conceptId: 'Choose a concept.',
      prompt: 'Enter a prompt.',
      reference: 'Enter a reference solution or rubric.',
    });
  });

  test('choice keys are one-based and validated against the options', () => {
    const valid = validateExerciseForm(
      form({
        format: 'choice',
        options: 'First\n\nSecond\nThird',
        key: '2',
      }),
    );
    expect(valid.errors).toEqual({});
    expect(valid.draft?.options).toEqual(['First', 'Second', 'Third']);
    expect(valid.draft?.key).toEqual([2]);

    const emptyKey = validateExerciseForm(
      form({ format: 'choice', options: 'First\nSecond', key: '' }),
    );
    expect(emptyKey.errors.key).toBe('Choose exactly one answer key option.');

    const twoKeys = validateExerciseForm(
      form({ format: 'choice', options: 'First\nSecond', key: '1, 2' }),
    );
    expect(twoKeys.errors.key).toBe('Choose exactly one answer key option.');

    const outOfRange = validateExerciseForm(
      form({ format: 'choice', options: 'First\nSecond', key: '3' }),
    );
    expect(outOfRange.errors.key).toBe('Answer key numbers must match the listed options.');

    const malformed = validateExerciseForm(
      form({ format: 'choice', options: 'First\nSecond', key: 'first' }),
    );
    expect(malformed.errors.key).toBe('Enter 1-based option numbers separated by commas.');
  });

  test('multiple selection keys are nonempty unique in-range subsets', () => {
    const valid = validateExerciseForm(
      form({ format: 'multiChoice', options: 'A\nB\nC', key: '3, 1' }),
    );
    expect(valid.errors).toEqual({});
    expect(valid.draft?.key).toEqual([3, 1]);

    const empty = validateExerciseForm(form({ format: 'multiChoice', options: 'A\nB', key: ' ' }));
    expect(empty.errors.key).toBe('Choose at least one answer key option.');

    const duplicate = validateExerciseForm(
      form({ format: 'multiChoice', options: 'A\nB', key: '1,1' }),
    );
    expect(duplicate.errors.key).toBe('Enter each answer key number once.');

    const range = validateExerciseForm(
      form({ format: 'multiChoice', options: 'A\nB', key: '1, 5' }),
    );
    expect(range.errors.key).toBe('Answer key numbers must match the listed options.');
  });

  test('ordering keys must be a permutation of all option numbers', () => {
    const valid = validateExerciseForm(
      form({ format: 'ordering', options: 'First\nSecond\nThird', key: '3,1,2' }),
    );
    expect(valid.errors).toEqual({});
    expect(valid.draft?.key).toEqual([3, 1, 2]);

    const wrongOrder = validateExerciseForm(
      form({ format: 'ordering', options: 'First\nSecond\nThird', key: '1,2,2' }),
    );
    expect(wrongOrder.errors.key).toBe('Enter each option number once, in the correct order.');

    const missing = validateExerciseForm(
      form({ format: 'ordering', options: 'First\nSecond', key: '1' }),
    );
    expect(missing.errors.key).toBe('Enter each option number once, in the correct order.');
  });

  test('options require 2 to 8 distinct lines within length', () => {
    const tooFew = validateExerciseForm(form({ format: 'choice', options: 'Only one', key: '1' }));
    expect(tooFew.errors.options).toBe('Enter between 2 and 8 options, one per line.');

    const tooMany = validateExerciseForm(
      form({
        format: 'choice',
        options: Array.from({ length: 9 }, (_, index) => `Option ${index + 1}`).join('\n'),
        key: '1',
      }),
    );
    expect(tooMany.errors.options).toBe('Enter between 2 and 8 options, one per line.');

    const tooLong = validateExerciseForm(
      form({
        format: 'choice',
        options: `${'a'.repeat(EXERCISE_OPTION_MAX_LENGTH + 1)}\nshort`,
        key: '1',
      }),
    );
    expect(tooLong.errors.options).toBe(
      `Keep each option to ${EXERCISE_OPTION_MAX_LENGTH} characters or fewer.`,
    );

    const duplicate = validateExerciseForm(
      form({ format: 'choice', options: 'Same\nSame', key: '1' }),
    );
    expect(duplicate.errors.options).toBe('Options must be distinct.');
  });

  test('prompt, reference and help fields enforce length and safe markup', () => {
    expect(validateExerciseForm(form({ prompt: '' })).errors.prompt).toBe('Enter a prompt.');
    expect(
      validateExerciseForm(form({ prompt: 'a'.repeat(EXERCISE_PROMPT_MAX_LENGTH + 1) })).errors
        .prompt,
    ).toBe(`Keep the prompt to ${EXERCISE_PROMPT_MAX_LENGTH} characters or fewer.`);
    expect(validateExerciseForm(form({ reference: '' })).errors.reference).toBe(
      'Enter a reference solution or rubric.',
    );
    expect(
      validateExerciseForm(form({ reference: 'a'.repeat(EXERCISE_REFERENCE_MAX_LENGTH + 1) }))
        .errors.reference,
    ).toBe(`Keep the reference to ${EXERCISE_REFERENCE_MAX_LENGTH} characters or fewer.`);

    expect(validateExerciseForm(form({ prompt: '<script>alert(1)</script>' })).errors.prompt).toBe(
      'Remove scripts, event handlers or HTML markup from the prompt.',
    );
    expect(
      validateExerciseForm(form({ prompt: '<div onclick="x()">hi</div>' })).errors.prompt,
    ).toContain('Remove scripts');
    expect(
      validateExerciseForm(form({ prompt: 'See [x](javascript:alert(1))' })).errors.prompt,
    ).toContain('Remove scripts');
    expect(
      validateExerciseForm(form({ reference: '<img src=x onerror=alert(1)>' })).errors.reference,
    ).toContain('Remove scripts');
    expect(validateExerciseForm(form({ hint: 'a'.repeat(1025) })).errors.hint).toBe(
      'Keep the hint to 1024 characters or fewer.',
    );
    expect(validateExerciseForm(form({ worked: 'a'.repeat(1025) })).errors.worked).toBe(
      'Keep the worked example to 1024 characters or fewer.',
    );
    expect(validateExerciseForm(form({ scaffold: 'a'.repeat(1025) })).errors.scaffold).toBe(
      'Keep the scaffold to 1024 characters or fewer.',
    );

    const guardedFields = [
      [form({ format: 'choice', options: '<b>A</b>\nB', key: '1' }), 'options', 'options'],
      [form({ hint: '<a href="x">hint</a>' }), 'hint', 'hint'],
      [form({ worked: '<script>alert(1)</script>' }), 'worked', 'worked example'],
      [form({ scaffold: '<iframe src=x>' }), 'scaffold', 'scaffold'],
      [form({ source: '<img src=x onerror=1>' }), 'source', 'source locator'],
    ] as const;
    for (const [input, errorField, fieldLabel] of guardedFields) {
      expect(validateExerciseForm(input).errors[errorField]).toBe(
        `Remove scripts, event handlers or HTML markup from the ${fieldLabel}.`,
      );
    }
  });

  test('fenced and inline code remain inert authoring text', () => {
    expect(hasUnsafeAuthoringMarkup('```html\n<script>alert(1)</script>\n```')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('Use `<div onclick="x">` as text.')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('Read <https://example.com/docs> for details.')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('Read https://example.com/docs for details.')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('Raw <strong>markup</strong> is rejected.')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('A plain 1 < 2 comparison is fine.')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('one = two')).toBe(false);
    expect(hasUnsafeAuthoringMarkup('Click onclick="alert(1)"')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('onmouseover=alert(1)')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('onkeydown=alert(1)')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('onload=alert(1)')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('ontoggle=alert(1)')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('ontouchstart=alert(1)')).toBe(true);
    expect(hasUnsafeAuthoringMarkup('a[href^="javascript:"]')).toBe(true);
  });

  test('reasoning prompts allow at most three nonblank lines within length', () => {
    const valid = validateExerciseForm(
      form({ reasoning: 'Why does a microtask run first?\n\nWhat happens next?' }),
    );
    expect(valid.errors).toEqual({});
    expect(valid.draft?.reasoning).toEqual([
      'Why does a microtask run first?',
      'What happens next?',
    ]);

    const tooMany = validateExerciseForm(form({ reasoning: 'one\ntwo\nthree\nfour' }));
    expect(tooMany.errors.reasoning).toBe('Add between 1 and 3 reasoning prompts, one per line.');

    const tooLong = validateExerciseForm(form({ reasoning: 'a'.repeat(301) }));
    expect(tooLong.errors.reasoning).toBe('Keep each reasoning prompt to 300 characters or fewer.');

    const unsafe = validateExerciseForm(form({ reasoning: '<b>why?</b>' }));
    expect(unsafe.errors.reasoning).toBe(
      'Remove scripts, event handlers or HTML markup from the reasoning prompts.',
    );
  });

  test('source locator is optional for new drafts but required when editing sourced items', () => {
    const valid = validateExerciseForm(form({ source: '  Textbook 2.1  ' }));
    expect(valid.draft?.source).toBe('Textbook 2.1');

    const cleared = validateExerciseForm(form({ source: ' ' }), { requireSource: true });
    expect(cleared.errors.source).toBe('Enter a source locator for a sourced question.');

    const tooLong = validateExerciseForm(
      form({ source: 'a'.repeat(EXERCISE_SOURCE_MAX_LENGTH + 1) }),
    );
    expect(tooLong.errors.source).toBe(
      `Keep the source locator to ${EXERCISE_SOURCE_MAX_LENGTH} characters or fewer.`,
    );
  });
});

describe('formFromPreview', () => {
  test('round-trips structured fields and 1-based keys', () => {
    const source = preview({
      origin: 'sourced',
      draft: {
        conceptId: 'concept-1',
        mode: 'code_reading',
        format: 'ordering',
        prompt: 'Predict the order.',
        options: ['log 1', 'promise', 'log 2'],
        key: [3, 1, 2],
        reference: 'Synchronous logs first.',
        reasoning: ['Why does the callback run later?'],
        hint: 'Count microtasks.',
        worked: 'A worked trace.',
        scaffold: 'The first line is _____ .',
        source: 'Interview question 4',
      },
    });
    const result = formFromPreview(source);
    expect(result.format).toBe('ordering');
    expect(result.options).toBe('log 1\npromise\nlog 2');
    expect(result.key).toBe('3, 1, 2');
    expect(result.reasoning).toBe('Why does the callback run later?');
    expect(result.source).toBe('Interview question 4');
    const validated = validateExerciseForm(result, { requireSource: true });
    expect(validated.errors).toEqual({});
    expect(validated.draft).toEqual(source.draft);
  });
});

describe('counts and summaries', () => {
  test('generation count honors protocol bounds and one-off requires one', () => {
    expect(parseGenerationCount('1', false).value).toBe(1);
    expect(parseGenerationCount(String(EXERCISE_GENERATION_COUNT_MAX), false).value).toBe(
      EXERCISE_GENERATION_COUNT_MAX,
    );
    expect(parseGenerationCount('0', false).error).toBe(
      `Enter a whole number between ${EXERCISE_GENERATION_COUNT_MIN} and ${EXERCISE_GENERATION_COUNT_MAX}.`,
    );
    expect(parseGenerationCount(String(EXERCISE_GENERATION_COUNT_MAX + 1), false).error).toContain(
      'Enter a whole number',
    );
    expect(parseGenerationCount('2', true).error).toBe(
      'One-off generation requires exactly 1 question.',
    );
    expect(parseGenerationCount('1', true)).toEqual({ value: 1, error: null });
    expect(parseGenerationCount('1.5', false).error).toContain('whole number');
  });

  test('test count honors protocol bounds', () => {
    expect(parseTestCount('1').value).toBe(EXERCISE_TEST_COUNT_MIN);
    expect(parseTestCount(String(EXERCISE_TEST_COUNT_MAX)).value).toBe(EXERCISE_TEST_COUNT_MAX);
    expect(parseTestCount('').error).toBe(
      `Enter a whole number between ${EXERCISE_TEST_COUNT_MIN} and ${EXERCISE_TEST_COUNT_MAX}.`,
    );
    expect(parseTestCount('9').error).toContain('whole number');
  });

  test('test scope summary reflects count, scope and repeat', () => {
    expect(testScopeSummary('5', 'Closures', false)).toBe('5 questions · Closures · Unseen first');
    expect(testScopeSummary('1', null, true)).toBe('1 question · Any concept · Seen allowed');
    expect(testScopeSummary('', 'Closures', false)).toBe('No count set · Closures · Unseen first');
  });

  test('merges pages while replacing repeated pins in place', () => {
    const first = summary({ questionId: 'a', questionRevision: 1, prompt: 'Old' });
    const second = summary({ questionId: 'b', questionRevision: 2 });
    const replacement = summary({ questionId: 'a', questionRevision: 1, prompt: 'New' });
    const merged = mergeQuestions([first, second], [replacement]);
    expect(merged.map((item) => item.prompt)).toEqual(['New', 'Explain the event loop.']);
    expect(questionPinKey(first)).toBe('a:1');
  });

  test('only approved and stale revisions are editable', () => {
    expect(canEditExerciseStatus('approved')).toBe(true);
    expect(canEditExerciseStatus('stale')).toBe(true);
    expect(canEditExerciseStatus('candidate')).toBe(false);
    expect(canEditExerciseStatus('private')).toBe(false);
    expect(canEditExerciseStatus('disputed')).toBe(false);
    expect(canEditExerciseStatus('retired')).toBe(false);
  });

  test('sourced retirement discloses prompt withdrawal from past cards', () => {
    expect(exerciseRetireCopy('sourced')).toEqual({
      title: 'Retire this sourced question?',
      message:
        'This sourced question and its attribution will be withdrawn, including its original prompt from past exercise cards. Confirmed results stay recorded.',
    });
    expect(exerciseRetireCopy('manual').title).toBe('Retire this question?');
    expect(exerciseRetireCopy('manual').message).toBe(
      'It will no longer be offered for practice. Past results keep their original prompt.',
    );
  });

  test('labels and tones are stable', () => {
    expect(exerciseSummaryMeta(summary(), 'Scopes')).toBe(
      'Scopes · Recall · Written answer · Manual',
    );
    expect(exerciseSummaryMeta(summary(), '')).toBe('concept-1 · Recall · Written answer · Manual');
    expect(exerciseOriginLabel('sourced')).toBe('Sourced');
    expect(exerciseStatusLabel('candidate')).toBe('Candidate');
    expect(exerciseStatusBadgeTone('approved')).toBe('success');
    expect(exerciseStatusBadgeTone('candidate')).toBe('warning');
    expect(exerciseStatusBadgeTone('disputed')).toBe('danger');
    expect(exerciseStatusBadgeTone('retired')).toBeUndefined();
    expect(exerciseJobStatusLabel('running')).toBe('Running');
    expect(exerciseJobStatusBadgeTone('ready')).toBe('success');
    expect(exerciseJobStatusBadgeTone('failed')).toBe('danger');
    expect(exerciseJobStatusBadgeTone('cancelled')).toBeUndefined();
  });
});

describe('bounded errors and notices', () => {
  test('extracts trimmed error text and bounds unknown failures', () => {
    expect(exerciseErrorText(new Error('  Refused\n\tdetails  '))).toBe('Refused details');
    expect(exerciseErrorText(new Error('   '))).toBe(EXERCISE_BANK_ERROR_FALLBACK);
    expect(exerciseErrorText('not an error')).toBe(EXERCISE_BANK_ERROR_FALLBACK);
    const long = exerciseErrorText(new Error('x'.repeat(500)));
    expect(long).toHaveLength(300);
    expect(long.endsWith('...')).toBe(true);
  });

  test('bounds long server notices', () => {
    expect(boundedExerciseNotice('  ready  ')).toBe('ready');
    expect(boundedExerciseNotice('x'.repeat(2000))).toHaveLength(1024);
  });
});
