import { expect, test } from 'vitest';
import {
  ExerciseActivitySchema,
  ExerciseItemSchema,
  LearningDocumentSchema,
  type ExerciseActivity,
  type ExerciseDraft,
  type ExerciseItem,
  type ExerciseMove,
  type ExercisePreview,
  type LearningBlock,
} from '@ophinion/protocol/llm';
import { GatewayError } from './errors.js';
import {
  advanceReview,
  createExerciseItem,
  moveExercise,
  startExercise,
} from './exercise-engine.js';

const BASE = {
  sessionId: 'session-1',
  operationId: 'operation-1',
  stepId: 'step-1',
  revision: 1,
};

function draft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept/async',
    mode: 'recall',
    format: 'choice',
    prompt:
      'Which callback runs last?\n\n```js\nconsole.log("sync");\nPromise.resolve().then(() => console.log("micro"));\n```',
    options: ['Synchronous log', 'Microtask', 'Macrotask'],
    key: [2],
    reference:
      'Synchronous statements run before queued microtasks. An alternative valid trace names each registration step.',
    reasoning: ['Why does that step run last?'],
    hint: 'Follow the queue.',
    worked: 'Synchronous logs drain first, then queued microtasks.',
    scaffold: 'Trace the steps: synchronous -> ___ -> ___',
    ...overrides,
  };
}

function preview(
  overrides: Partial<ExercisePreview> = {},
  draftOverrides: Partial<ExerciseDraft> = {},
): ExercisePreview {
  const body = draft(draftOverrides);
  return {
    questionId: 'q-1',
    questionRevision: 1,
    conceptId: body.conceptId,
    mode: body.mode,
    format: body.format,
    prompt: body.prompt,
    origin: 'manual',
    status: 'approved',
    exposed: false,
    ...overrides,
    draft: body,
  };
}

function choicePreview(overrides: Partial<ExercisePreview> = {}): ExercisePreview {
  return preview(overrides);
}

function answerPreview(
  overrides: Partial<ExercisePreview> = {},
  draftOverrides: Partial<ExerciseDraft> = {},
): ExercisePreview {
  return preview(overrides, {
    mode: 'recall',
    format: 'answer',
    options: undefined,
    key: undefined,
    reasoning: undefined,
    prompt: 'Explain why the microtask runs last.',
    ...draftOverrides,
  });
}

function orderingPreview(overrides: Partial<ExercisePreview> = {}): ExercisePreview {
  return preview(overrides, {
    mode: 'diagnostic',
    format: 'ordering',
    prompt: 'Order the synchronous and queued steps.',
    options: ['Synchronous log', 'Microtask', 'Macrotask'],
    key: [1, 2, 3],
    reasoning: undefined,
  });
}

function multiPreview(overrides: Partial<ExercisePreview> = {}): ExercisePreview {
  return preview(overrides, {
    mode: 'diagnostic',
    format: 'multiChoice',
    prompt: 'Select queued callbacks.',
    options: ['Microtask', 'Macrotask', 'Synchronous log'],
    key: [1, 2],
    reasoning: undefined,
  });
}

function itemOf(
  question: ExercisePreview,
  occurrenceId = `occ-${question.questionId}`,
): ExerciseItem {
  return createExerciseItem(question, 'v1', 'Event loop order', occurrenceId);
}

function optionIds(item: ExerciseItem): string[] {
  const block = item.document.blocks.find(
    (entry): entry is Extract<LearningBlock, { kind: 'choice' | 'multiChoice' | 'ordering' }> =>
      entry.kind === 'choice' || entry.kind === 'multiChoice' || entry.kind === 'ordering',
  );
  if (block === undefined) return [];
  return block.options.map((option) => option.id);
}

function moveOf(move: Record<string, unknown> & { kind: ExerciseMove['kind'] }): ExerciseMove {
  return { ...BASE, ...move } as unknown as ExerciseMove;
}

function respond(
  activity: ExerciseActivity,
  answer: string,
  selection: string[] | undefined,
  questions: (ExercisePreview | undefined)[],
): ExerciseActivity {
  const move: ExerciseMove =
    selection === undefined
      ? moveOf({ kind: 'respond', answer })
      : moveOf({ kind: 'respond', answer, selection });
  return moveExercise(activity, move, questions);
}

function simpleMove(
  activity: ExerciseActivity,
  kind: Exclude<ExerciseMove['kind'], 'respond'>,
  questions: (ExercisePreview | undefined)[] = [],
): ExerciseActivity {
  return moveExercise(activity, { ...BASE, kind } as unknown as ExerciseMove, questions);
}

function failure(run: () => unknown): GatewayError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    return error as GatewayError;
  }
  throw new Error('Expected the operation to throw a GatewayError.');
}

function snapshot(activity: ExerciseActivity): string {
  return JSON.stringify(activity);
}

function expectValidActivity(activity: ExerciseActivity): void {
  const parsed = ExerciseActivitySchema.safeParse(activity);
  expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true);
}

test('creates an opaque stable learning document without leaking private fields', () => {
  const dangerous = preview(
    {},
    {
      prompt: 'Predict the order.\n\n```html\n<script>alert("x")</script>\n```',
    },
  );
  const first = itemOf(dangerous, 'occ-stable');
  const second = itemOf(dangerous, 'occ-stable');

  expect(first.questionId).toBe('q-1');
  expect(first.questionRevision).toBe(1);
  expect(first.repeat).toBe(false);
  expect(first.assistance).toBe('none');
  expect(first.reasons).toEqual([]);
  expect(first.reasoning).toEqual(['Why does that step run last?']);
  expect(first.document).toEqual(second.document);
  expect(LearningDocumentSchema.safeParse(first.document).success).toBe(true);

  const serialized = JSON.stringify(first.document);
  expect(serialized).not.toContain('Synchronous statements run before queued microtasks');
  expect(serialized).not.toContain('Follow the queue');
  expect(serialized).not.toContain('Synchronous logs drain first');
  expect(serialized).not.toContain('Trace the steps');
  expect(serialized).not.toContain('console.log');
  expect(serialized).toContain('alert(\\"x\\")');

  const ids = optionIds(first);
  expect(new Set(ids).size).toBe(3);
  expect(ids.every((id) => !id.includes('0') || id.length > 1)).toBe(true);
  const blocks = first.document.blocks;
  expect(blocks.map((block) => block.kind)).toEqual(['markdown', 'choice', 'submit']);
  const markdown = blocks[0];
  expect(markdown?.kind === 'markdown' ? markdown.text : '').toContain('script');
});

test('builds ordering documents with the first-party ordering widget and opaque option identities', () => {
  const question = orderingPreview();
  const item = itemOf(question);
  expect(LearningDocumentSchema.safeParse(item.document).success).toBe(true);
  const ordering = item.document.blocks.find(
    (block): block is Extract<LearningBlock, { kind: 'ordering' }> => block.kind === 'ordering',
  );
  expect(ordering?.widget).toEqual({ owner: 'ai-tutor', name: 'Ordering', version: 1 });
  expect(ordering?.options.map((option) => option.label)).toEqual([
    'Synchronous log',
    'Microtask',
    'Macrotask',
  ]);
  expect(new Set(ordering?.options.map((option) => option.id)).size).toBe(3);
  expect(JSON.stringify(item.document)).not.toContain('key');
});

test('supplies default reasoning only for structured recall and code reading', () => {
  expect(itemOf(choicePreview()).reasoning).toEqual(['Why does that step run last?']);
  expect(
    itemOf(
      preview(
        {},
        {
          mode: 'recall',
          format: 'choice',
          reasoning: undefined,
        },
      ),
    ).reasoning,
  ).toEqual(['Why?']);
  expect(
    itemOf(
      preview(
        {},
        {
          mode: 'code_reading',
          format: 'answer',
          options: undefined,
          key: undefined,
          reasoning: undefined,
          prompt: 'Predict the output of the snippet.',
        },
      ),
    ).reasoning,
  ).toEqual(['Why?']);
  expect(itemOf(answerPreview()).reasoning).toEqual([]);
  expect(itemOf(answerPreview({}, { mode: 'explain' })).reasoning).toEqual([]);
  expect(
    itemOf(
      preview(
        {},
        {
          mode: 'explain',
          format: 'choice',
          reasoning: undefined,
        },
      ),
    ).reasoning,
  ).toEqual([]);
  expect(
    itemOf(
      preview(
        {},
        {
          mode: 'diagnostic',
          format: 'choice',
          reasoning: undefined,
        },
      ),
    ).reasoning,
  ).toEqual([]);
  expect(
    itemOf(
      preview(
        {},
        {
          mode: 'diagnostic',
          format: 'choice',
          reasoning: ['Why?', 'What changes if order reverses?'],
        },
      ),
    ).reasoning,
  ).toEqual(['Why?', 'What changes if order reverses?']);
});

test('records sourced provenance and repeat exposure', () => {
  const sourced = preview(
    { origin: 'sourced', exposed: true },
    { source: 'Interview notes, 2024, question 3' },
  );
  const item = itemOf(sourced);
  expect(item.origin).toBe('sourced');
  expect(item.source).toBe('Interview notes, 2024, question 3');
  expect(item.repeat).toBe(true);

  const missingSource = failure(() => itemOf(preview({ origin: 'sourced' })));
  expect(missingSource.code).toBe('invalid_request');
});

test('rejects malformed options, keys, lengths and reasoning before building an item', () => {
  const invalidDrafts: ExerciseDraft[] = [
    draft({ options: ['Same', 'Same'], key: [1] }),
    draft({ options: ['Only one'], key: [1] }),
    draft({ options: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'], key: [1] }),
    draft({ key: [0] }),
    draft({ key: [2, 2] }),
    draft({ key: [4] }),
    draft({ key: [1, 2] }),
    draft({ options: ['A', 'B'], key: [1, 2] }),
    draft({ reasoning: [] as unknown as string[] }),
    draft({ reasoning: ['Valid', '   '] }),
    draft({ reasoning: ['x'.repeat(301)] }),
    draft({ reasoning: ['Only', 'Two', 'Three', 'Four'] }),
  ];
  // An empty reasoning list is allowed as "absent"; recall choice still defaults to Why?.
  expect(itemOf(preview({}, invalidDrafts[8] ?? {})).reasoning).toEqual(['Why?']);
  for (const bad of invalidDrafts.filter((_, index) => index !== 8)) {
    const body: ExercisePreview = {
      ...preview(),
      mode: bad.mode,
      format: bad.format,
      prompt: bad.prompt,
      draft: bad,
    };
    const error = failure(() => createExerciseItem(body, 'v1', 'Title', 'occ-bad'));
    expect(error.code).toBe('invalid_request');
  }
  const orderingBad = orderingPreview();
  orderingBad.draft.key = [1, 1, 2];
  expect(failure(() => itemOf(orderingBad)).code).toBe('invalid_request');
  const shortTitle = failure(() => createExerciseItem(choicePreview(), 'v1', '   ', 'occ'));
  expect(shortTitle.code).toBe('invalid_request');
  const longConcept = failure(() =>
    createExerciseItem(choicePreview(), 'x'.repeat(129), 'Title', 'occ'),
  );
  expect(longConcept.code).toBe('invalid_request');
  const blankPrompt = failure(() => itemOf(preview({}, { prompt: '   ' })));
  expect(blankPrompt.code).toBe('invalid_request');
});

test('starts unguided practice directly at answer and guided practice at worked', () => {
  const question = choicePreview();
  const item = itemOf(question);

  const unguided = startExercise([item], 'practice', false, [question]);
  expect(unguided.stage).toBe('answer');
  expect(unguided.help).toBeUndefined();
  expect(unguided.index).toBe(0);
  expect(unguided.part).toBe(0);
  expect(unguided.items[0]?.assistance).toBe('none');

  const guided = startExercise([item], 'practice', true, [question]);
  expect(guided.stage).toBe('worked');
  expect(guided.help).toBe('Synchronous logs drain first, then queued microtasks.');
  expect(guided.items[0]?.assistance).toBe('scaffold');
  expect(guided.items[0]?.reasons).toEqual([]);

  const scaffold = simpleMove(guided, 'guide', [question]);
  expect(scaffold.stage).toBe('scaffold');
  expect(scaffold.help).toBe('Trace the steps: synchronous -> ___ -> ___');
  expect(scaffold.items[0]?.assistance).toBe('scaffold');

  const independent = simpleMove(scaffold, 'independent', [question]);
  expect(independent.stage).toBe('answer');
  expect(independent.help).toBeUndefined();
  expect(independent.items[0]?.assistance).toBe('scaffold');
});

test('start validates item bounds and resets test items while practice preserves supplied work', () => {
  const question = choicePreview();
  const item = itemOf(question);
  const empty = failure(() => startExercise([], 'practice', false, [question]));
  expect(empty.code).toBe('invalid_request');
  const tooMany = failure(() =>
    startExercise(
      Array.from({ length: 9 }, () => item),
      'test',
      false,
      [question],
    ),
  );
  expect(tooMany.code).toBe('invalid_request');

  const worked = itemOf(question);
  worked.answer = 'previous answer';
  worked.selection = [optionIds(worked)[1] ?? ''];
  worked.reasons = ['previous reason'];
  worked.feedback = { verdict: 'correct', reference: 'old' };
  worked.rating = 'correct';
  worked.assistance = 'hint';

  const practice = startExercise([worked], 'practice', false, [question]);
  expect(practice.items[0]).toMatchObject({
    answer: 'previous answer',
    rating: 'correct',
    assistance: 'hint',
  });

  const testActivity = startExercise([worked], 'test', true, [question]);
  expect(testActivity.stage).toBe('answer');
  expect(testActivity.help).toBeUndefined();
  expect(testActivity.items[0]).not.toHaveProperty('answer');
  expect(testActivity.items[0]).not.toHaveProperty('selection');
  expect(testActivity.items[0]).not.toHaveProperty('feedback');
  expect(testActivity.items[0]).not.toHaveProperty('rating');
  expect(testActivity.items[0]?.reasons).toEqual([]);
  expect(testActivity.items[0]?.assistance).toBe('none');
});

test('collects required reasoning before releasing practice feedback and reference', () => {
  const question = choicePreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const before = snapshot(activity);
  const selected = optionIds(item)[1];

  const afterAnswer = respond(activity, '', selected === undefined ? [] : [selected], [question]);
  expect(snapshot(activity)).toBe(before);
  expect(afterAnswer.stage).toBe('reasoning');
  expect(afterAnswer.part).toBe(0);
  expect(afterAnswer.items[0]?.answer).toBe('2. Microtask');
  expect(afterAnswer.items[0]?.selection).toEqual([selected]);
  expect(afterAnswer.items[0]?.feedback).toBeUndefined();
  expect(JSON.stringify(afterAnswer)).not.toContain(
    'Synchronous statements run before queued microtasks',
  );

  const blankReason = failure(() => respond(afterAnswer, '   ', undefined, [question]));
  expect(blankReason.code).toBe('invalid_request');

  const feedback = respond(
    afterAnswer,
    'The queued microtask drains after synchronous statements.',
    undefined,
    [question],
  );
  expect(feedback.stage).toBe('feedback');
  expect(feedback.part).toBe(0);
  expect(feedback.items[0]?.reasons).toEqual([
    'The queued microtask drains after synchronous statements.',
  ]);
  expect(feedback.items[0]?.feedback).toMatchObject({
    verdict: 'correct',
    reference:
      'Synchronous statements run before queued microtasks. An alternative valid trace names each registration step.',
  });
  expect(feedback.items[0]?.feedback?.detail).toContain('only the conclusion');
  expect(feedback.items[0]?.feedback?.detail).toContain('different valid route');
  expect(feedback.items[0]?.rating).toBeUndefined();
  expect(feedback.items[0]?.assistance).toBe('none');
});

test('marks an incorrect fixed key without inventing a reasoning verdict', () => {
  const question = preview(
    {},
    {
      mode: 'diagnostic',
      reasoning: undefined,
    },
  );
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const ids = optionIds(item);
  const wrong = ids[0];
  const after = respond(activity, '', wrong === undefined ? [] : [wrong], [question]);
  expect(after.stage).toBe('feedback');
  expect(after.items[0]?.feedback?.verdict).toBe('incorrect');
  expect(after.items[0]?.feedback?.reference).toContain('Synchronous statements');
  expect(after.items[0]?.feedback?.detail).toContain('does not match the expected key');
  expect(after.items[0]?.rating).toBeUndefined();
});

test('multiple selection compares sets and ordering compares sequences', () => {
  const multi = multiPreview();
  const multiItem = itemOf(multi);
  const multiIds = optionIds(multiItem);
  const multiActivity = startExercise([multiItem], 'practice', false, [multi]);
  const reversed = respond(multiActivity, '', [multiIds[1] ?? '', multiIds[0] ?? ''], [multi]);
  expect(reversed.stage).toBe('feedback');
  expect(reversed.items[0]?.feedback?.verdict).toBe('correct');
  expect(reversed.items[0]?.answer).toBe('1. Microtask\n2. Macrotask');

  const wrongSet = respond(multiActivity, '', [multiIds[0] ?? '', multiIds[2] ?? ''], [multi]);
  expect(wrongSet.items[0]?.feedback?.verdict).toBe('incorrect');

  const ordering = orderingPreview();
  const orderingItem = itemOf(ordering);
  const orderingIds = optionIds(orderingItem);
  const orderingActivity = startExercise([orderingItem], 'practice', false, [ordering]);
  const ordered = respond(
    orderingActivity,
    '',
    [orderingIds[0] ?? '', orderingIds[1] ?? '', orderingIds[2] ?? ''],
    [ordering],
  );
  expect(ordered.items[0]?.feedback?.verdict).toBe('correct');
  const misordered = respond(
    orderingActivity,
    '',
    [orderingIds[1] ?? '', orderingIds[0] ?? '', orderingIds[2] ?? ''],
    [ordering],
  );
  expect(misordered.items[0]?.feedback?.verdict).toBe('incorrect');
});

test('free-text answers stay pending against criteria and accept alternative phrasing', () => {
  const question = answerPreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const first = respond(
    activity,
    'Queued work waits until the synchronous stack empties.',
    undefined,
    [question],
  );
  expect(first.stage).toBe('feedback');
  expect(first.items[0]?.feedback?.verdict).toBe('pending');
  expect(first.items[0]?.feedback?.reference).toContain('Synchronous statements');
  expect(first.items[0]?.feedback?.detail).toContain('reference rubric');
  expect(first.items[0]?.feedback?.detail).toContain('confirm a rating');
  expect(first.items[0]?.rating).toBeUndefined();

  const other = answerPreview({ questionId: 'q-2' });
  const otherItem = itemOf(other);
  const alternative = respond(
    startExercise([otherItem], 'practice', false, [other]),
    'The event loop drains microtasks after each synchronous turn.',
    undefined,
    [other],
  );
  expect(alternative.items[0]?.feedback?.verdict).toBe('pending');
});

test('code reading requires separate reasoning even for a free-text prediction', () => {
  const question = preview(
    {},
    {
      mode: 'code_reading',
      format: 'answer',
      options: undefined,
      key: undefined,
      reasoning: undefined,
      prompt:
        'Predict the printed order.\n\n```js\nconsole.log(1);\nPromise.resolve().then(() => console.log(2));\nconsole.log(3);\n```',
    },
  );
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const after = respond(activity, '1, 3, 2', undefined, [question]);
  expect(after.stage).toBe('reasoning');
  expect(after.items[0]?.reasoning).toEqual(['Why?']);
  expect(after.items[0]?.feedback).toBeUndefined();

  const blockedReveal = failure(() => simpleMove(after, 'reveal', [question]));
  expect(blockedReveal.code).toBe('conflict');
  expect(blockedReveal.domainCode).toBe('reasoning_required');

  const feedback = respond(
    after,
    'Promises queue a microtask that runs after the current synchronous script.',
    undefined,
    [question],
  );
  expect(feedback.stage).toBe('feedback');
  expect(feedback.items[0]?.feedback?.verdict).toBe('pending');
  expect(feedback.items[0]?.answer).toBe('1, 3, 2');
});

test('rejects invalid selections and empty answers without mutating activity', () => {
  const question = orderingPreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const ids = optionIds(item);
  const before = snapshot(activity);
  const invalidSelections: string[][] = [
    [],
    [ids[0] ?? 'missing', ids[0] ?? 'missing', ids[1] ?? 'missing'],
    [ids[0] ?? 'missing', ids[1] ?? 'missing'],
    [ids[0] ?? 'missing', ids[1] ?? 'missing', 'unknown'],
  ];
  for (const selection of invalidSelections) {
    const error = failure(() => respond(activity, '', selection, [question]));
    expect(error.code).toBe('invalid_request');
  }
  expect(failure(() => respond(activity, '   ', undefined, [question])).code).toBe(
    'invalid_request',
  );
  expect(failure(() => respond(activity, 'x'.repeat(2049), undefined, [question])).code).toBe(
    'invalid_request',
  );
  expect(snapshot(activity)).toBe(before);

  const choice = choicePreview();
  const choiceItem = itemOf(choice);
  const choiceActivity = startExercise([choiceItem], 'practice', false, [choice]);
  const choiceIds = optionIds(choiceItem);
  const nonEmptyAnswerWithSelection: ExerciseMove = moveOf({
    kind: 'respond',
    answer: 'not the derived answer',
    selection: [choiceIds[0] ?? ''],
  });
  expect(
    failure(() => moveExercise(choiceActivity, nonEmptyAnswerWithSelection, [choice])).code,
  ).toBe('invalid_request');
  const answerFormatActivity = startExercise([itemOf(answerPreview())], 'practice', false, [
    answerPreview(),
  ]);
  expect(
    failure(() =>
      respond(answerFormatActivity, '', [optionIds(choiceItem)[0] ?? ''], [answerPreview()]),
    ).code,
  ).toBe('invalid_request');
});

test('manual free-text fallback for a valid pinned structured question is pending with criteria and rateable', () => {
  const question = choicePreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const after = respond(activity, 'Microtasks run after synchronous code.', undefined, [question]);
  expect(after.stage).toBe('reasoning');
  const feedback = respond(
    after,
    'Because queued callbacks wait for the current synchronous turn.',
    undefined,
    [question],
  );
  expect(feedback.stage).toBe('feedback');
  expectValidActivity(feedback);
  expect(feedback.items[0]?.selection).toBeUndefined();
  expect(feedback.items[0]?.feedback?.verdict).toBe('pending');
  expect(feedback.items[0]?.feedback?.reference).toContain('Synchronous statements');
  expect(feedback.items[0]?.feedback?.detail).toContain('without a structured selection');
  expect(feedback.items[0]?.rating).toBeUndefined();

  const rated = moveExercise(feedback, moveOf({ kind: 'rate', outcome: 'partial' }), [question]);
  expect(rated.items[0]?.rating).toBe('partial');
  const finished = advanceReview(rated);
  expect(finished.stage).toBe('finished');
  expect(finished.items[0]?.rating).toBe('partial');
});

test('manual fallback without a valid pinned preview stays unavailable and has no reference', () => {
  const question = choicePreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const after = respond(activity, 'Microtasks run after synchronous code.', undefined, []);
  expect(after.stage).toBe('reasoning');
  const feedback = respond(
    after,
    'Because queued callbacks wait for the current synchronous turn.',
    undefined,
    [],
  );
  expect(feedback.stage).toBe('feedback');
  expect(feedback.items[0]?.feedback?.verdict).toBe('unavailable');
  expect(feedback.items[0]?.feedback).not.toHaveProperty('reference');
  expect(feedback.items[0]?.feedback?.detail).toContain('Automatic checking is unavailable');
  const rated = moveExercise(feedback, moveOf({ kind: 'rate', outcome: 'partial' }), []);
  expect(rated.items[0]?.rating).toBe('partial');
});

test('handles scaffolded retries, updates and reveal without advancing', () => {
  const question = choicePreview();
  const item = itemOf(question);
  const guided = startExercise([item], 'practice', true, [question]);
  const scaffold = simpleMove(guided, 'guide', [question]);
  const ids = optionIds(item);
  const wrong = ids[0];
  const right = ids[1];

  const first = respond(scaffold, '', wrong === undefined ? [] : [wrong], [question]);
  expect(first.stage).toBe('scaffold');
  expect(first.scaffoldAnswer).toBe('1. Synchronous log');
  expect(first.notice).toContain('does not match');
  expect(first.items[0]?.answer).toBeUndefined();
  expect(first.items[0]?.rating).toBeUndefined();

  const retry = respond(first, '', right === undefined ? [] : [right], [question]);
  expect(retry.stage).toBe('scaffold');
  expect(retry.scaffoldAnswer).toBe('2. Microtask');
  expect(retry.notice).toContain('matches the expected answer');

  const free = respond(scaffold, 'I filled the middle step.', undefined, [question]);
  expect(free.stage).toBe('scaffold');
  expect(free.scaffoldAnswer).toBe('I filled the middle step.');
  expect(free.notice?.toLowerCase()).toContain('revise');

  const revealed = simpleMove(scaffold, 'reveal', [question]);
  expect(revealed.stage).toBe('scaffold');
  expect(revealed.help).toContain('Synchronous statements run before queued microtasks');
  expect(revealed.items[0]?.assistance).toBe('revealed');

  const independent = simpleMove(revealed, 'independent', [question]);
  expect(independent.stage).toBe('answer');
  expect(independent.help).toBeUndefined();
  expect(independent.items[0]?.assistance).toBe('revealed');
});

test('escalates hints and applies explicit reveal assistance', () => {
  const question = answerPreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);

  const hinted = simpleMove(activity, 'hint', [question]);
  expect(hinted.help).toBe('Follow the queue.');
  expect(hinted.items[0]?.assistance).toBe('hint');
  expect(hinted.stage).toBe('answer');

  const scaffolded = simpleMove(hinted, 'hint', [question]);
  expect(scaffolded.help).toBe('Trace the steps: synchronous -> ___ -> ___');
  expect(scaffolded.items[0]?.assistance).toBe('scaffold');

  const exhausted = simpleMove(scaffolded, 'hint', [question]);
  expect(exhausted.help).toBe('Trace the steps: synchronous -> ___ -> ___');
  expect(exhausted.notice).toContain('No further hint');

  const revealed = simpleMove(activity, 'reveal', [question]);
  expect(revealed.help).toContain('Synchronous statements run before queued microtasks');
  expect(revealed.items[0]?.assistance).toBe('revealed');
  expect(revealed.stage).toBe('answer');
  const afterRevealHint = simpleMove(revealed, 'hint', [question]);
  expect(afterRevealHint.notice).toContain('already revealed');
});

test('reveals without advancing when no reasoning is required, and refuses missing references', () => {
  const question = answerPreview();
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', false, [question]);
  const revealed = simpleMove(activity, 'reveal', [question]);
  expect(revealed.stage).toBe('answer');
  expect(revealed.help).toBe(question.draft.reference);
  expect(revealed.items[0]?.assistance).toBe('revealed');

  const missing = failure(() => simpleMove(activity, 'reveal', []));
  expect(missing.code).toBe('not_found');
});

test('retry invalidates prediction, reasons and feedback and marks the item revealed', () => {
  const question = choicePreview();
  const item = itemOf(question);
  let activity = startExercise([item], 'practice', false, [question]);
  const ids = optionIds(item);
  const right = ids[1];
  activity = respond(activity, '', right === undefined ? [] : [right], [question]);
  activity = respond(activity, 'Because the queue drains after the stack.', undefined, [question]);
  expect(activity.stage).toBe('feedback');
  expect(activity.items[0]?.feedback?.verdict).toBe('correct');
  expect(activity.items[0]?.assistance).toBe('none');

  const retried = simpleMove(activity, 'retry', [question]);
  expect(retried.stage).toBe('answer');
  expect(retried.items[0]).not.toHaveProperty('answer');
  expect(retried.items[0]).not.toHaveProperty('selection');
  expect(retried.items[0]).not.toHaveProperty('feedback');
  expect(retried.items[0]?.reasons).toEqual([]);
  expect(retried.items[0]?.assistance).toBe('revealed');
  expect(retried.help).toBeUndefined();

  const changed = respond(retried, '', ids[0] === undefined ? [] : [ids[0]], [question]);
  expect(changed.stage).toBe('reasoning');
  expect(changed.items[0]?.reasons).toEqual([]);
  expect(changed.items[0]?.feedback).toBeUndefined();

  const answered = respond(changed, 'The earlier queue position decides the order.', undefined, [
    question,
  ]);
  expect(answered.stage).toBe('feedback');
  expect(answered.items[0]?.feedback?.verdict).toBe('incorrect');

  const revised = moveExercise(answered, moveOf({ kind: 'revise', part: 0 }), [question]);
  expect(revised.stage).toBe('reasoning');
  expect(revised.part).toBe(0);
  expect(revised.items[0]?.feedback).toBeUndefined();
  expect(revised.items[0]?.rating).toBeUndefined();
  expect(revised.items[0]?.reasons).toEqual(['The earlier queue position decides the order.']);

  const revisedFeedback = respond(
    revised,
    'The stack must clear before queued microtasks run.',
    undefined,
    [question],
  );
  expect(revisedFeedback.stage).toBe('feedback');
  expect(revisedFeedback.items[0]?.reasons).toEqual([
    'The stack must clear before queued microtasks run.',
  ]);

  const invalidPart = failure(() =>
    moveExercise(answered, moveOf({ kind: 'revise', part: 1 }), [question]),
  );
  expect(invalidPart.code).toBe('invalid_request');
  const lateRevise = failure(() =>
    moveExercise(
      startExercise([item], 'practice', false, [question]),
      moveOf({ kind: 'revise', part: 0 }),
      [question],
    ),
  );
  expect(lateRevise.code).toBe('conflict');
});

test('revising an earlier reasoning part invalidates later dependent reasons and feedback', () => {
  const question = preview(
    {},
    {
      mode: 'diagnostic',
      format: 'choice',
      reasoning: ['What runs first?', 'What runs last?'],
      options: ['A', 'B'],
      key: [1],
    },
  );
  const item = itemOf(question);
  let activity = startExercise([item], 'practice', false, [question]);
  activity = respond(activity, '', [optionIds(item)[0] ?? ''], [question]);
  activity = respond(activity, 'First reason.', undefined, [question]);
  activity = respond(activity, 'Second reason.', undefined, [question]);
  expect(activity.stage).toBe('feedback');
  expect(activity.items[0]?.reasons).toEqual(['First reason.', 'Second reason.']);

  const revised = moveExercise(activity, moveOf({ kind: 'revise', part: 0 }), [question]);
  expect(revised.stage).toBe('reasoning');
  expect(revised.items[0]?.feedback).toBeUndefined();
  expect(revised.items[0]?.reasons).toEqual(['First reason.', 'Second reason.']);
  expect(revised.items[0]?.assistance).toBe('revealed');

  const replaced = respond(revised, 'Revised first reason.', undefined, [question]);
  expect(replaced.stage).toBe('reasoning');
  expect(replaced.part).toBe(1);
  expect(replaced.items[0]?.reasons).toEqual(['Revised first reason.']);
  expect(replaced.items[0]?.feedback).toBeUndefined();

  const finished = respond(replaced, 'New second reason.', undefined, [question]);
  expect(finished.stage).toBe('feedback');
  expect(finished.items[0]?.reasons).toEqual(['Revised first reason.', 'New second reason.']);
  expect(finished.items[0]?.feedback?.verdict).toBe('correct');
});

test('revises pre-submission test reasoning from reasoning and answer stages without releasing feedback', () => {
  const question = preview(
    { questionId: 'q-test-revise' },
    {
      mode: 'diagnostic',
      format: 'choice',
      reasoning: ['What runs first?', 'What runs last?'],
      options: ['First', 'Second'],
      key: [1],
    },
  );
  const item = itemOf(question);
  const questions = [question];
  let activity = startExercise([item], 'test', false, questions);
  expect(
    failure(() => moveExercise(activity, moveOf({ kind: 'revise', part: 0 }), questions)).code,
  ).toBe('conflict');

  activity = respond(activity, '', [optionIds(item)[0] ?? ''], questions);
  expect(activity.stage).toBe('reasoning');
  const fromReasoning = moveExercise(activity, moveOf({ kind: 'revise', part: 0 }), questions);
  expect(fromReasoning.stage).toBe('reasoning');
  expect(fromReasoning.part).toBe(0);
  expect(fromReasoning.items[0]?.feedback).toBeUndefined();
  expect(fromReasoning.items[0]?.assistance).toBe('none');

  activity = respond(fromReasoning, 'First part.', undefined, questions);
  activity = respond(activity, 'Second part.', undefined, questions);
  expect(activity.stage).toBe('answer');
  expect(activity.items[0]?.reasoning).toHaveLength(2);
  expectValidActivity(activity);

  const fromAnswer = moveExercise(activity, moveOf({ kind: 'revise', part: 1 }), questions);
  expect(fromAnswer.stage).toBe('reasoning');
  expect(fromAnswer.part).toBe(1);
  expect(fromAnswer.items[0]?.reasons).toEqual(['First part.', 'Second part.']);
  expect(fromAnswer.items[0]?.feedback).toBeUndefined();
  expect(fromAnswer.items[0]?.assistance).toBe('none');
  expectValidActivity(fromAnswer);

  const resubmitted = respond(fromAnswer, 'Changed second part.', undefined, questions);
  expect(resubmitted.stage).toBe('answer');
  expect(resubmitted.items[0]?.reasons).toEqual(['First part.', 'Changed second part.']);
  expect(resubmitted.items[0]?.feedback).toBeUndefined();
  expect(JSON.stringify(resubmitted)).not.toContain('Synchronous statements');
  expectValidActivity(resubmitted);
});

test('multi-part reasoning advances one part at a time and resumes missing positions', () => {
  const question = preview(
    {},
    {
      mode: 'diagnostic',
      format: 'choice',
      reasoning: ['What runs first?', 'What runs last?'],
      options: ['A', 'B'],
      key: [1],
    },
  );
  const item = itemOf(question);
  let activity = startExercise([item], 'practice', false, [question]);
  activity = respond(activity, '', [optionIds(item)[0] ?? ''], [question]);
  expect(activity.stage).toBe('reasoning');
  expect(activity.part).toBe(0);
  activity = respond(activity, 'The synchronous statement runs first.', undefined, [question]);
  expect(activity.stage).toBe('reasoning');
  expect(activity.part).toBe(1);
  expect(activity.items[0]?.reasons).toEqual(['The synchronous statement runs first.']);
  const final = respond(activity, 'The queued microtask runs last.', undefined, [question]);
  expect(final.stage).toBe('feedback');
  expect(final.part).toBe(0);
  expect(final.items[0]?.reasons).toEqual([
    'The synchronous statement runs first.',
    'The queued microtask runs last.',
  ]);
});

test('dismissed practice cancels without a rating and cancel preserves work', () => {
  const question = answerPreview();
  const item = itemOf(question);
  let activity = startExercise([item], 'practice', false, [question]);
  activity = respond(activity, 'Queued work runs after sync code.', undefined, [question]);
  expect(activity.stage).toBe('feedback');
  const dismissed = simpleMove(activity, 'dismiss', [question]);
  expect(dismissed.stage).toBe('cancelled');
  expect(dismissed.items[0]?.dismissed).toBe(true);
  expect(dismissed.items[0]?.rating).toBeUndefined();
  expect(dismissed.items[0]?.answer).toBe('Queued work runs after sync code.');
  expect(failure(() => simpleMove(dismissed, 'dismiss', [question])).code).toBe('conflict');

  const cancelled = simpleMove(activity, 'cancel', [question]);
  expect(cancelled.stage).toBe('cancelled');
  expect(cancelled.items[0]?.answer).toBe('Queued work runs after sync code.');
  expect(failure(() => respond(cancelled, 'late answer', undefined, [question])).code).toBe(
    'conflict',
  );
});

test('dispute and transfer preserve activity for the session service and guard their stages', () => {
  const question = answerPreview();
  const item = itemOf(question);
  let activity = startExercise([item], 'practice', false, [question]);
  expect(failure(() => simpleMove(activity, 'dispute', [question])).code).toBe('conflict');
  expect(failure(() => simpleMove(activity, 'transfer', [question])).code).toBe('conflict');

  const guided = startExercise([item], 'practice', true, [question]);
  const scaffold = simpleMove(guided, 'guide', [question]);
  const before = snapshot(scaffold);
  const transfer = simpleMove(scaffold, 'transfer', [question]);
  expect(snapshot(scaffold)).toBe(before);
  expect(transfer).toEqual(scaffold);

  activity = respond(activity, 'Queued callbacks run after sync code.', undefined, [question]);
  expect(activity.stage).toBe('feedback');
  const disputed = simpleMove(activity, 'dispute', [question]);
  expect(disputed).toEqual(activity);
  const transferFeedback = simpleMove(activity, 'transfer', [question]);
  expect(transferFeedback).toEqual(activity);
});

test('practice rate validates stage and idempotent outcome, and advanceReview ends finished', () => {
  const question = answerPreview();
  const item = itemOf(question);
  const fresh = startExercise([item], 'practice', false, [question]);
  expect(
    failure(() => moveExercise(fresh, moveOf({ kind: 'rate', outcome: 'correct' }), [question]))
      .code,
  ).toBe('conflict');

  const feedback = respond(fresh, 'Sync then queued microtasks.', undefined, [question]);
  const rated = moveExercise(feedback, moveOf({ kind: 'rate', outcome: 'partial' }), [question]);
  expect(rated.stage).toBe('feedback');
  expect(rated.items[0]?.rating).toBe('partial');
  const same = moveExercise(rated, moveOf({ kind: 'rate', outcome: 'partial' }), [question]);
  expect(same.items[0]?.rating).toBe('partial');
  expect(
    failure(() => moveExercise(rated, moveOf({ kind: 'rate', outcome: 'correct' }), [question]))
      .code,
  ).toBe('conflict');

  const unrated = failure(() => advanceReview(feedback));
  expect(unrated.code).toBe('conflict');
  const finished = advanceReview(feedback, 'correct');
  expect(finished.stage).toBe('finished');
  expect(finished.items[0]?.rating).toBe('correct');
  expect(finished.items[0]?.answer).toBe('Sync then queued microtasks.');
  expect(failure(() => advanceReview(finished)).code).toBe('conflict');
  expect(failure(() => moveExercise(finished, moveOf({ kind: 'hint' }), [question])).code).toBe(
    'conflict',
  );

  const directly = simpleMove(rated, 'cancel', [question]);
  expect(directly.stage).toBe('cancelled');
});

test('practice with multiple items advances to the next item and finishes after the last', () => {
  const firstQuestion = answerPreview();
  const secondQuestion = answerPreview({ questionId: 'q-2' });
  const firstItem = itemOf(firstQuestion);
  const secondItem = itemOf(secondQuestion);
  let activity = startExercise([firstItem, secondItem], 'practice', false, [
    firstQuestion,
    secondQuestion,
  ]);
  activity = respond(activity, 'First explanation.', undefined, [firstQuestion, secondQuestion]);
  activity = advanceReview(activity, 'correct');
  expect(activity.stage).toBe('answer');
  expect(activity.index).toBe(1);
  expect(activity.help).toBeUndefined();
  expect(activity.items[0]?.answer).toBe('First explanation.');

  activity = respond(activity, 'Second explanation.', undefined, [firstQuestion, secondQuestion]);
  const finished = advanceReview(activity, 'incorrect');
  expect(finished.stage).toBe('finished');
  expect(finished.items[1]?.rating).toBe('incorrect');
  expect(finished.items[1]?.answer).toBe('Second explanation.');
});

test('test navigation stores submitted values, withholds all secrets and derives gaps', () => {
  const choiceQuestion = choicePreview();
  const orderingQuestion = orderingPreview({ questionId: 'q-2' });
  const choiceItem = itemOf(choiceQuestion);
  const orderingItem = itemOf(orderingQuestion);
  let activity = startExercise([choiceItem, orderingItem], 'test', true, [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(activity.stage).toBe('answer');
  expect(activity.help).toBeUndefined();
  expect(JSON.stringify(activity)).not.toContain(
    'Synchronous statements run before queued microtasks',
  );
  expect(JSON.stringify(activity)).not.toContain('Follow the queue');
  expect(activity.items.every((entry) => entry.feedback === undefined)).toBe(true);

  const choiceIds = optionIds(choiceItem);
  activity = respond(activity, '', choiceIds[1] === undefined ? [] : [choiceIds[1]], [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(activity.stage).toBe('reasoning');
  expect(activity.items[0]?.feedback).toBeUndefined();
  expect(activity.items[0]?.rating).toBeUndefined();
  activity = respond(
    activity,
    'The microtask is queued behind the synchronous script.',
    undefined,
    [choiceQuestion, orderingQuestion],
  );
  expect(activity.stage).toBe('answer');
  expect(activity.items[0]?.feedback).toBeUndefined();
  expect(activity.items[0]?.answer).toBe('2. Microtask');

  const afterNavigate = moveExercise(activity, moveOf({ kind: 'navigate', index: 1 }), [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(afterNavigate.index).toBe(1);
  expect(afterNavigate.stage).toBe('answer');
  expect(afterNavigate.part).toBe(0);

  const orderingIds = optionIds(orderingItem);
  const orderingResponse = respond(afterNavigate, '', orderingIds, [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(orderingResponse.items[1]?.answer).toBe('1. Synchronous log\n2. Microtask\n3. Macrotask');
  expect(orderingResponse.items[1]?.feedback).toBeUndefined();

  const back = moveExercise(orderingResponse, moveOf({ kind: 'navigate', index: 0 }), [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(back.index).toBe(0);
  expect(back.items[0]?.answer).toBe('2. Microtask');
  expect(back.items[0]?.reasons).toEqual([
    'The microtask is queued behind the synchronous script.',
  ]);

  const gapWarning = failure(() =>
    moveExercise(activity, moveOf({ kind: 'finishTest' }), [choiceQuestion, orderingQuestion]),
  );
  expect(gapWarning.code).toBe('invalid_request');
  expect(gapWarning.domainCode).toBe('test_gaps');
  expect(gapWarning.message).toContain('1 unanswered question');

  const accepted = moveExercise(activity, moveOf({ kind: 'finishTest', acceptGaps: true }), [
    choiceQuestion,
    orderingQuestion,
  ]);
  expect(accepted.stage).toBe('summary');
  expect(accepted.items[0]?.feedback?.verdict).toBe('correct');
  expect(accepted.items[0]?.feedback?.reference).toContain('Synchronous statements');
  expect(accepted.items[1]?.feedback).toBeUndefined();
  expect(accepted.items[0]?.rating).toBeUndefined();
});

test('test finish warns about missing required reasoning and can accept the gap', () => {
  const question = choicePreview();
  const item = itemOf(question);
  let activity = startExercise([item], 'test', false, [question]);
  activity = respond(activity, '', [optionIds(item)[0] ?? ''], [question]);
  expect(activity.stage).toBe('reasoning');
  const warning = failure(() => moveExercise(activity, moveOf({ kind: 'finishTest' }), [question]));
  expect(warning.code).toBe('invalid_request');
  expect(warning.domainCode).toBe('test_gaps');
  expect(warning.message).toContain('missing required reasoning');

  const accepted = moveExercise(activity, moveOf({ kind: 'finishTest', acceptGaps: true }), [
    question,
  ]);
  expect(accepted.stage).toBe('summary');
  expect(accepted.items[0]?.feedback).toBeUndefined();
  expect(accepted.items[0]?.answer).toBe('1. Synchronous log');
});

test('review walks answered items one at a time with ratings, dismissal and frozen responses', () => {
  const questionA = answerPreview();
  const questionB = choicePreview({ questionId: 'q-2' });
  const questionC = orderingPreview({ questionId: 'q-3' });
  const itemA = itemOf(questionA);
  const itemB = itemOf(questionB);
  const itemC = itemOf(questionC);
  const questions = [questionA, questionB, questionC];

  let activity = startExercise([itemA, itemB, itemC], 'test', false, questions);
  activity = respond(activity, 'Answer A.', undefined, questions);
  activity = moveExercise(activity, moveOf({ kind: 'navigate', index: 1 }), questions);
  activity = respond(activity, '', [optionIds(itemB)[0] ?? ''], questions);
  activity = respond(activity, 'Reason B.', undefined, questions);
  activity = moveExercise(activity, moveOf({ kind: 'navigate', index: 2 }), questions);
  // Item C stays unanswered.

  activity = moveExercise(activity, moveOf({ kind: 'finishTest', acceptGaps: true }), questions);
  expect(activity.stage).toBe('summary');
  expect(activity.items[0]?.feedback?.verdict).toBe('pending');
  expect(activity.items[1]?.feedback?.verdict).toBe('incorrect');
  expect(activity.items[2]?.feedback).toBeUndefined();

  expect(failure(() => advanceReview(activity)).code).toBe('conflict');
  expect(
    failure(() => moveExercise(activity, moveOf({ kind: 'rate', outcome: 'correct' }), questions))
      .code,
  ).toBe('conflict');

  const frozen = failure(() => respond(activity, 'too late', undefined, questions));
  expect(frozen.code).toBe('conflict');
  expect(
    failure(() => moveExercise(activity, moveOf({ kind: 'navigate', index: 0 }), questions)).code,
  ).toBe('conflict');
  expect(
    failure(() => moveExercise(activity, moveOf({ kind: 'revise', part: 0 }), questions)).code,
  ).toBe('conflict');

  const review = simpleMove(activity, 'review', questions);
  expect(review.stage).toBe('review');
  expect(review.index).toBe(0);
  const reviewSnapshot = snapshot(review);
  for (const kind of [
    'retry',
    'hint',
    'reveal',
    'guide',
    'independent',
    'transfer',
    'cancel',
  ] as const) {
    expect(failure(() => simpleMove(review, kind, questions)).code).toBe('conflict');
  }
  expect(snapshot(review)).toBe(reviewSnapshot);
  expect(failure(() => moveExercise(review, { ...BASE, kind: 'finishTest' }, questions)).code).toBe(
    'conflict',
  );

  const firstRated = advanceReview(review, 'correct');
  expect(firstRated.stage).toBe('review');
  expect(firstRated.index).toBe(1);
  expect(firstRated.items[0]?.rating).toBe('correct');
  expect(firstRated.items[0]?.answer).toBe('Answer A.');
  expect(firstRated.items[1]?.answer).toBe('1. Synchronous log');
  expect(firstRated.items[1]?.reasons).toEqual(['Reason B.']);
  expect(failure(() => simpleMove(firstRated, 'cancel', questions)).code).toBe('conflict');

  const secondDismissed = simpleMove(firstRated, 'dismiss', questions);
  expect(secondDismissed.stage).toBe('finished');
  expect(secondDismissed.items[1]?.dismissed).toBe(true);
  expect(secondDismissed.items[1]?.rating).toBeUndefined();
  expect(secondDismissed.items[2]?.rating).toBeUndefined();

  // Unanswered item C never entered review; finish after the last answered item.
  const ratedOnly = advanceReview(review, 'incorrect');
  expect(ratedOnly.stage).toBe('review');
  expect(ratedOnly.index).toBe(1);
  const dismissed = simpleMove(ratedOnly, 'dismiss', questions);
  expect(dismissed.stage).toBe('finished');
  expect(dismissed.items[0]?.rating).toBe('incorrect');
  expect(dismissed.items[0]?.answer).toBe('Answer A.');
  expect(dismissed.items[1]?.answer).toBe('1. Synchronous log');
  expect(failure(() => simpleMove(dismissed, 'cancel', questions)).code).toBe('conflict');
});

test('submitted tests reject cancel and review never changes answers or reasons', () => {
  const questionA = choicePreview();
  const questionB = orderingPreview({ questionId: 'q-2' });
  const questions = [questionA, questionB];
  const itemA = itemOf(questionA);
  const itemB = itemOf(questionB);
  let activity = startExercise([itemA, itemB], 'test', false, questions);
  activity = respond(activity, '', [optionIds(itemA)[1] ?? ''], questions);
  activity = respond(activity, 'Queued after synchronous code.', undefined, questions);
  activity = moveExercise(activity, moveOf({ kind: 'navigate', index: 1 }), questions);
  activity = respond(activity, '', optionIds(itemB), questions);
  activity = moveExercise(activity, moveOf({ kind: 'finishTest' }), questions);
  expect(activity.stage).toBe('summary');
  const summary = snapshot(activity);
  expect(failure(() => simpleMove(activity, 'cancel', questions)).code).toBe('conflict');
  expect(snapshot(activity)).toBe(summary);

  const review = simpleMove(activity, 'review', questions);
  const beforeReview = snapshot(review);
  expect(failure(() => simpleMove(review, 'cancel', questions)).code).toBe('conflict');
  expect(failure(() => respond(review, 'changed', undefined, questions)).code).toBe('conflict');
  expect(
    failure(() => moveExercise(review, moveOf({ kind: 'navigate', index: 1 }), questions)).code,
  ).toBe('conflict');
  expect(
    failure(() => moveExercise(review, moveOf({ kind: 'revise', part: 0 }), questions)).code,
  ).toBe('conflict');
  expect(failure(() => moveExercise(review, { ...BASE, kind: 'finishTest' }, questions)).code).toBe(
    'conflict',
  );
  expect(snapshot(review)).toBe(beforeReview);

  const rated = moveExercise(review, moveOf({ kind: 'rate', outcome: 'correct' }), questions);
  expect(rated.items[0]?.rating).toBe('correct');
  expect(rated.items[0]?.answer).toBe('2. Microtask');
  expect(rated.items[0]?.reasons).toEqual(['Queued after synchronous code.']);
  expect(failure(() => simpleMove(rated, 'cancel', questions)).code).toBe('conflict');
  const finished = advanceReview(rated);
  expect(finished.stage).toBe('review');
  expect(finished.items[0]?.answer).toBe('2. Microtask');
  expect(finished.items[1]?.answer).toBe('1. Synchronous log\n2. Microtask\n3. Macrotask');
  expect(failure(() => simpleMove(finished, 'cancel', questions)).code).toBe('conflict');
});

test('review ends finished when no answered items exist and dismiss skips rating', () => {
  const question = answerPreview();
  const item = itemOf(question);
  let activity = startExercise(
    [item, itemOf(answerPreview({ questionId: 'q-2' }))],
    'test',
    false,
    [question],
  );
  activity = moveExercise(activity, moveOf({ kind: 'finishTest', acceptGaps: true }), [question]);
  expect(activity.stage).toBe('summary');
  const review = simpleMove(activity, 'review', [question]);
  expect(review.stage).toBe('finished');

  const question2 = choicePreview({ questionId: 'q-3' });
  const item2 = itemOf(question2);
  let second = startExercise([item2], 'test', false, [question2]);
  second = respond(second, '', [optionIds(item2)[1] ?? ''], [question2]);
  second = respond(second, 'Because the microtask is queued.', undefined, [question2]);
  second = moveExercise(second, moveOf({ kind: 'finishTest' }), [question2]);
  expect(second.stage).toBe('summary');
  const reviewSecond = simpleMove(second, 'review', [question2]);
  const dismissed = simpleMove(reviewSecond, 'dismiss', [question2]);
  expect(dismissed.stage).toBe('finished');
  expect(dismissed.items[0]?.dismissed).toBe(true);
});

test('finalizes pending and unavailable feedback in submitted tests and preserves ratings across review', () => {
  const pendingQuestion = answerPreview();
  const disputedQuestion: ExercisePreview = {
    ...choicePreview({ questionId: 'q-2' }),
    status: 'disputed',
  };
  const pendingItem = itemOf(pendingQuestion);
  const disputedItem = itemOf(disputedQuestion);
  let activity = startExercise([pendingItem, disputedItem], 'test', false, [
    pendingQuestion,
    disputedQuestion,
  ]);
  activity = respond(activity, 'Free-text prediction.', undefined, [
    pendingQuestion,
    disputedQuestion,
  ]);
  activity = moveExercise(activity, moveOf({ kind: 'navigate', index: 1 }), [
    pendingQuestion,
    disputedQuestion,
  ]);
  activity = respond(
    activity,
    '',
    [optionIds(disputedItem)[1] ?? ''],
    [pendingQuestion, disputedQuestion],
  );
  activity = respond(activity, 'A submitted explanation.', undefined, [
    pendingQuestion,
    disputedQuestion,
  ]);
  activity = moveExercise(activity, moveOf({ kind: 'finishTest' }), [
    pendingQuestion,
    disputedQuestion,
  ]);
  expect(activity.stage).toBe('summary');
  expect(activity.items[0]?.feedback).toMatchObject({
    verdict: 'pending',
    reference: pendingQuestion.draft.reference,
  });
  expect(activity.items[1]?.feedback?.verdict).toBe('unavailable');
  expect(activity.items[1]?.feedback).not.toHaveProperty('reference');
  const review = simpleMove(activity, 'review', [pendingQuestion, disputedQuestion]);
  expect(review.stage).toBe('review');
  expect(review.items[review.index]?.questionId).toBe('q-1');
  const next = advanceReview(review, 'partial');
  expect(next.index).toBe(1);
  expect(next.items[0]?.rating).toBe('partial');
  const final = advanceReview(next, 'incorrect');
  expect(final.stage).toBe('finished');
  expect(final.items[1]?.rating).toBe('incorrect');
});

test('tests allow cancellation without credit and refuse guidance or help controls', () => {
  const question = answerPreview();
  const item = itemOf(question);
  let activity = startExercise([item], 'test', false, [question]);
  expect(failure(() => simpleMove(activity, 'hint', [question])).code).toBe('conflict');
  expect(failure(() => simpleMove(activity, 'reveal', [question])).code).toBe('conflict');
  expect(failure(() => simpleMove(activity, 'guide', [question])).code).toBe('conflict');
  expect(failure(() => simpleMove(activity, 'independent', [question])).code).toBe('conflict');
  expect(failure(() => simpleMove(activity, 'retry', [question])).code).toBe('conflict');
  expect(
    failure(() => moveExercise(activity, moveOf({ kind: 'navigate', index: 1 }), [question])).code,
  ).toBe('invalid_request');

  activity = respond(activity, 'A prediction.', undefined, [question]);
  const cancelled = simpleMove(activity, 'cancel', [question]);
  expect(cancelled.stage).toBe('cancelled');
  expect(cancelled.items[0]?.rating).toBeUndefined();
  expect(simpleMove(cancelled, 'cancel', [question])).toEqual(cancelled);
  expect(failure(() => respond(cancelled, 'late answer', undefined, [question])).code).toBe(
    'conflict',
  );
});

test('a transfer-style second item finishes on one confirmation while preserving the old item', () => {
  const oldQuestion = answerPreview({ questionId: 'q-old' });
  const newQuestion = answerPreview({ questionId: 'q-new' });
  const oldItem = itemOf(oldQuestion);
  const newItem = itemOf(newQuestion);
  let oldActivity = startExercise([oldItem], 'practice', true, [oldQuestion]);
  oldActivity = simpleMove(oldActivity, 'guide', [oldQuestion]);
  oldActivity = respond(oldActivity, 'Scaffold work.', undefined, [oldQuestion]);
  const transferred: ExerciseActivity = {
    ...oldActivity,
    items: [oldActivity.items[0]!, newItem],
    index: 1,
    stage: 'answer',
  };
  const before = snapshot(transferred);
  const answered = respond(transferred, 'Fresh independent explanation.', undefined, [
    oldQuestion,
    newQuestion,
  ]);
  expect(snapshot(transferred)).toBe(before);
  expect(answered.index).toBe(1);
  expect(answered.scaffoldAnswer).toBe('Scaffold work.');
  expect(answered.items[0]?.assistance).toBe('scaffold');
  expect(answered.items[0]?.reasons).toEqual([]);
  expect(answered.items[0]?.answer).toBeUndefined();
  const finished = advanceReview(answered, 'correct');
  expect(finished.stage).toBe('finished');
  expect(finished.items[1]?.rating).toBe('correct');
  expect(finished.items[1]?.answer).toBe('Fresh independent explanation.');
});

test('uses authored misconception rules for targeted reasoning feedback', () => {
  const reference = [
    'Synchronous statements run before queued microtasks.',
    'Misconception: parallel | concurrently | at the same time => Callbacks are queued, not run in parallel; the event loop drains them one at a time.',
    'Misconception: faster | speed => A faster callback still waits for the synchronous stack to clear.',
  ].join('\n');
  const question = preview({}, { reference });
  const item = itemOf(question);
  const ids = optionIds(item);

  const right = startExercise([item], 'practice', false, [question]);
  const correct = respond(right, '', [ids[1] ?? ''], [question]);
  const luckyGuess = respond(
    correct,
    'They run IN PARALLEL, so the second queued callback fires.',
    undefined,
    [question],
  );
  expect(luckyGuess.stage).toBe('feedback');
  expectValidActivity(luckyGuess);
  expect(luckyGuess.items[0]?.feedback?.verdict).toBe('correct');
  expect(luckyGuess.items[0]?.feedback?.reference).toBe(
    'Synchronous statements run before queued microtasks.',
  );
  expect(luckyGuess.items[0]?.feedback?.detail).toContain('misconception');
  expect(luckyGuess.items[0]?.feedback?.detail).toContain(
    'Callbacks are queued, not run in parallel',
  );
  expect(luckyGuess.items[0]?.feedback?.detail).toContain('only the conclusion');
  expect(luckyGuess.items[0]?.rating).toBeUndefined();

  const alternative = respond(
    correct,
    'The synchronous stack clears before the queued microtask runs.',
    undefined,
    [question],
  );
  expect(alternative.items[0]?.feedback?.verdict).toBe('correct');
  expect(alternative.items[0]?.feedback?.reference).toBe(
    'Synchronous statements run before queued microtasks.',
  );
  expect(alternative.items[0]?.feedback?.detail).not.toContain('misconception');

  const left = startExercise([item], 'practice', false, [question]);
  const wrongAnswer = respond(left, '', [ids[0] ?? ''], [question]);
  const wrongReason = respond(
    wrongAnswer,
    'The callback is faster than the synchronous statement.',
    undefined,
    [question],
  );
  expect(wrongReason.items[0]?.feedback?.verdict).toBe('incorrect');
  expect(wrongReason.items[0]?.feedback?.detail).toContain('misconception');
  expect(wrongReason.items[0]?.feedback?.detail).toContain(
    'A faster callback still waits for the synchronous stack to clear',
  );

  const normalized = answerPreview(
    { questionId: 'q-normalized' },
    {
      reference:
        'Criteria line.\nMisconception: registration order => Registration order sets the FIFO queue position.',
    },
  );
  const normalizedFeedback = respond(
    startExercise([itemOf(normalized)], 'practice', false, [normalized]),
    'The REGISTRATION, ORDER decides which callback runs first.',
    undefined,
    [normalized],
  );
  expect(normalizedFeedback.items[0]?.feedback?.detail).toContain(
    'Registration order sets the FIFO queue position',
  );

  const manual = preview(
    { questionId: 'q-manual' },
    {
      mode: 'diagnostic',
      format: 'choice',
      reasoning: undefined,
      reference:
        'Criteria line.\nMisconception: parallel => Callbacks are queued sequentially, not run in parallel.',
    },
  );
  const manualFeedback = respond(
    startExercise([itemOf(manual)], 'practice', false, [manual]),
    'They execute in parallel threads.',
    undefined,
    [manual],
  );
  expect(manualFeedback.items[0]?.feedback?.verdict).toBe('pending');
  expect(manualFeedback.items[0]?.feedback?.reference).toBe('Criteria line.');
  expect(manualFeedback.items[0]?.feedback?.detail).toContain('misconception');
  expect(manualFeedback.items[0]?.feedback?.detail).toContain('Callbacks are queued sequentially');

  const invalidRule = answerPreview(
    { questionId: 'q-invalid-rule' },
    { reference: 'Criteria stays.\nMisconception: malformed line without an arrow' },
  );
  const invalidRuleFeedback = respond(
    startExercise([itemOf(invalidRule)], 'practice', false, [invalidRule]),
    'A normal explanation.',
    undefined,
    [invalidRule],
  );
  expect(invalidRuleFeedback.items[0]?.feedback?.reference).toContain(
    'Misconception: malformed line without an arrow',
  );

  const fencedRule = answerPreview(
    { questionId: 'q-fenced-rule' },
    { reference: 'Criteria.\n```\nMisconception: parallel => Inert code text.\n```' },
  );
  const fencedFeedback = respond(
    startExercise([itemOf(fencedRule)], 'practice', false, [fencedRule]),
    'Parallel execution is mentioned.',
    undefined,
    [fencedRule],
  );
  expect(fencedFeedback.items[0]?.feedback?.reference).toContain(
    'Misconception: parallel => Inert code text.',
  );
  expect(fencedFeedback.items[0]?.feedback?.detail).not.toContain('Inert code text');
});

test('invalidated source items cannot be rated while disputed items remain rateable', () => {
  for (const status of ['stale', 'retired'] as const) {
    const question = preview(
      { questionId: `q-${status}`, status },
      { mode: 'diagnostic', reasoning: undefined },
    );
    const item = itemOf(question);
    const activity = startExercise([item], 'practice', false, [question]);
    const feedback = respond(activity, '', [optionIds(item)[0] ?? ''], [question]);
    expect(feedback.stage).toBe('feedback');
    expect(feedback.items[0]?.feedback?.verdict).toBe('unavailable');
    expect(feedback.items[0]?.feedback).not.toHaveProperty('reference');
    expect(feedback.items[0]?.feedback?.detail).toContain('cannot be rated');
    expectValidActivity(feedback);
    expect(
      failure(() =>
        moveExercise(feedback, moveOf({ kind: 'rate', outcome: 'correct' }), [question]),
      ).domainCode,
    ).toBe('question_invalidated');
    const dismissed = simpleMove(feedback, 'dismiss', [question]);
    expect(dismissed.stage).toBe('cancelled');
    expectValidActivity(dismissed);
    expect(dismissed.items[0]?.rating).toBeUndefined();
  }

  const disputedQuestion = preview(
    { questionId: 'q-disputed', status: 'disputed' },
    { mode: 'diagnostic', reasoning: undefined },
  );
  const disputedItem = itemOf(disputedQuestion);
  const disputedFeedback = respond(
    startExercise([disputedItem], 'practice', false, [disputedQuestion]),
    '',
    [optionIds(disputedItem)[0] ?? ''],
    [disputedQuestion],
  );
  expect(disputedFeedback.items[0]?.feedback?.verdict).toBe('unavailable');
  expect(disputedFeedback.items[0]?.feedback).not.toHaveProperty('reference');
  const ratedDispute = moveExercise(
    disputedFeedback,
    moveOf({ kind: 'rate', outcome: 'partial' }),
    [disputedQuestion],
  );
  expect(ratedDispute.items[0]?.rating).toBe('partial');
  expect(advanceReview(ratedDispute).stage).toBe('finished');

  const approved = preview(
    { questionId: 'q-later-retired', status: 'approved' },
    { mode: 'diagnostic', reasoning: undefined },
  );
  const approvedItem = itemOf(approved);
  const approvedFeedback = respond(
    startExercise([approvedItem], 'practice', false, [approved]),
    '',
    [optionIds(approvedItem)[0] ?? ''],
    [approved],
  );
  expect(approvedFeedback.items[0]?.feedback?.verdict).toBe('incorrect');
  const retiredAfter: ExercisePreview = { ...approved, status: 'retired' };
  expect(
    failure(() =>
      moveExercise(approvedFeedback, moveOf({ kind: 'rate', outcome: 'incorrect' }), [
        retiredAfter,
      ]),
    ).domainCode,
  ).toBe('question_invalidated');

  // Feedback text never gates rating: only the structured preview status does.
  const textOnly = {
    ...approvedFeedback,
    items: approvedFeedback.items.map((entry) => ({
      ...entry,
      feedback: {
        verdict: 'unavailable' as const,
        detail:
          'This question is stale and cannot be checked automatically right now. Your work is preserved, but this item cannot be rated.',
      },
    })),
  };
  const ratedWithApprovedPreview = moveExercise(
    textOnly,
    moveOf({ kind: 'rate', outcome: 'partial' }),
    [approved],
  );
  expect(ratedWithApprovedPreview.items[0]?.rating).toBe('partial');
  expect(
    failure(() =>
      moveExercise(textOnly, moveOf({ kind: 'rate', outcome: 'partial' }), [retiredAfter]),
    ).domainCode,
  ).toBe('question_invalidated');
});

test('invalidated source items stay reviewable but unratable in tests', () => {
  const question = answerPreview(
    { questionId: 'q-retired-test', status: 'retired' },
    { mode: 'diagnostic', reasoning: undefined },
  );
  const item = itemOf(question);
  let activity = startExercise([item], 'test', false, [question]);
  activity = respond(activity, 'A submitted prediction.', undefined, [question]);
  activity = moveExercise(activity, moveOf({ kind: 'finishTest' }), [question]);
  expect(activity.stage).toBe('summary');
  expect(activity.items[0]?.feedback?.verdict).toBe('unavailable');
  expect(activity.items[0]?.feedback?.detail).toContain('cannot be rated');
  const review = simpleMove(activity, 'review', [question]);
  expect(review.stage).toBe('review');
  expect(
    failure(() => moveExercise(review, moveOf({ kind: 'rate', outcome: 'correct' }), [question]))
      .domainCode,
  ).toBe('question_invalidated');
  const dismissed = simpleMove(review, 'dismiss', [question]);
  expect(dismissed.stage).toBe('finished');
  expect(dismissed.items[0]?.dismissed).toBe(true);
  expect(dismissed.items[0]?.rating).toBeUndefined();
});

test('representative engine states satisfy the strict protocol schemas', () => {
  const choiceQuestion = choicePreview();
  const orderQuestion = orderingPreview({ questionId: 'q-schema-order' });
  const answerQuestion = answerPreview({ questionId: 'q-schema-answer' });

  for (const question of [choiceQuestion, orderQuestion, answerQuestion]) {
    for (const status of ['approved', 'private', 'candidate', 'disputed', 'stale'] as const) {
      const candidate: ExercisePreview = { ...question, status };
      expect(ExerciseItemSchema.safeParse(itemOf(candidate)).success).toBe(true);
    }
  }

  const choiceItem = itemOf(choiceQuestion);
  let practice = startExercise([choiceItem], 'practice', true, [choiceQuestion]);
  expectValidActivity(practice);
  practice = simpleMove(practice, 'guide', [choiceQuestion]);
  expectValidActivity(practice);
  practice = respond(practice, 'A scaffold answer.', undefined, [choiceQuestion]);
  expectValidActivity(practice);
  practice = simpleMove(practice, 'reveal', [choiceQuestion]);
  expectValidActivity(practice);
  practice = simpleMove(practice, 'independent', [choiceQuestion]);
  expectValidActivity(practice);
  practice = respond(practice, '', [optionIds(choiceItem)[1] ?? ''], [choiceQuestion]);
  expectValidActivity(practice);
  practice = respond(practice, 'Because the stack drains first.', undefined, [choiceQuestion]);
  expectValidActivity(practice);
  practice = simpleMove(practice, 'retry', [choiceQuestion]);
  expectValidActivity(practice);
  practice = respond(practice, '', [optionIds(choiceItem)[1] ?? ''], [choiceQuestion]);
  practice = respond(practice, 'Again because the stack drains first.', undefined, [
    choiceQuestion,
  ]);
  expectValidActivity(practice);
  const rated = moveExercise(practice, moveOf({ kind: 'rate', outcome: 'correct' }), [
    choiceQuestion,
  ]);
  expectValidActivity(rated);
  expectValidActivity(advanceReview(rated));
  expectValidActivity(simpleMove(practice, 'dismiss', [choiceQuestion]));
  expectValidActivity(simpleMove(practice, 'cancel', [choiceQuestion]));

  const orderItem = itemOf(orderQuestion);
  let testActivity = startExercise([choiceItem, orderItem], 'test', false, [
    choiceQuestion,
    orderQuestion,
  ]);
  expectValidActivity(testActivity);
  testActivity = respond(
    testActivity,
    '',
    [optionIds(choiceItem)[1] ?? ''],
    [choiceQuestion, orderQuestion],
  );
  expectValidActivity(testActivity);
  testActivity = respond(testActivity, 'Queued after synchronous statements.', undefined, [
    choiceQuestion,
    orderQuestion,
  ]);
  expectValidActivity(testActivity);
  testActivity = moveExercise(testActivity, moveOf({ kind: 'navigate', index: 1 }), [
    choiceQuestion,
    orderQuestion,
  ]);
  expectValidActivity(testActivity);
  testActivity = respond(testActivity, '', optionIds(orderItem), [choiceQuestion, orderQuestion]);
  expectValidActivity(testActivity);
  testActivity = moveExercise(testActivity, moveOf({ kind: 'finishTest' }), [
    choiceQuestion,
    orderQuestion,
  ]);
  expectValidActivity(testActivity);
  expectValidActivity(simpleMove(testActivity, 'review', [choiceQuestion, orderQuestion]));
  const reviewed = simpleMove(testActivity, 'review', [choiceQuestion, orderQuestion]);
  expectValidActivity(advanceReview(reviewed, 'correct'));
  expect(
    failure(() => simpleMove(testActivity, 'cancel', [choiceQuestion, orderQuestion])).code,
  ).toBe('conflict');

  const longReference = `${'Reference criteria sentence. '.repeat(55)}End.`;
  expect(longReference.length).toBeGreaterThan(1024);
  expect(longReference.length).toBeLessThanOrEqual(2048);
  const longQuestion = answerPreview(
    { questionId: 'q-long-reference' },
    { reference: longReference },
  );
  const revealed = simpleMove(
    startExercise([itemOf(longQuestion)], 'practice', false, [longQuestion]),
    'reveal',
    [longQuestion],
  );
  expect(revealed.help?.length).toBeLessThanOrEqual(1024);
  expectValidActivity(revealed);
});

test('all moves are immutable and leave input activity untouched', () => {
  const question = preview(
    {},
    {
      mode: 'diagnostic',
      format: 'choice',
      reasoning: ['Why?'],
    },
  );
  const item = itemOf(question);
  const activity = startExercise([item], 'practice', true, [question]);
  const before = snapshot(activity);
  let current = simpleMove(activity, 'guide', [question]);
  expect(snapshot(activity)).toBe(before);
  const mid = snapshot(current);
  current = simpleMove(current, 'hint', [question]);
  expect(snapshot(current)).not.toBe(mid);
  const afterHint = snapshot(current);
  current = simpleMove(current, 'independent', [question]);
  expect(snapshot(current)).not.toBe(afterHint);
  const independent = snapshot(current);
  current = respond(current, '', [optionIds(item)[0] ?? ''], [question]);
  expect(snapshot(current)).not.toBe(independent);
});
