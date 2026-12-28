import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  ChatTurnTutorSchema,
  LEARNING_ANSWER_MAX_LENGTH,
  LEARNING_BLOCK_KINDS,
  LEARNING_BLOCK_OPTIONS_MAX,
  LEARNING_DOCUMENT_MAX_BYTES,
  LEARNING_DOCUMENT_MAX_DEPTH,
  LEARNING_DOCUMENT_MAX_NODES,
  LEARNING_DOCUMENT_VERSION,
  LEARNING_INPUT_MAX_LENGTH,
  LEARNING_WIDGETS_MAX_COUNT,
  LearningDocumentSchema,
  SetTutorAccessArgsSchema,
  StudyActionSchema,
  StudyStepSchema,
  StudyTutorRequestSchema,
  TutorAccessSchema,
  TutorPresentEffectSchema,
  learningAnswer,
  learningDocumentText,
} from './index.js';
import type {
  LearningBlock,
  LearningDocument,
  LearningOption,
  LearningWidgetRef,
  StudyStep,
  TutorAccess,
} from './index.js';

const encodedModelId = `${encodeURIComponent('provider')}/org/model`;

const choiceOptions: LearningOption[] = [
  { id: 'opt-linear', label: '$n$' },
  { id: 'opt-log', label: '$\\log n$' },
  { id: 'opt-square', label: '$n^2$' },
];

const orderingWidget: LearningWidgetRef = { owner: 'ai-tutor', name: 'Ordering', version: 1 };

const matchingWidget: LearningWidgetRef = { owner: 'ai-tutor', name: 'Matching', version: 1 };

const codeTraceWidget: LearningWidgetRef = { owner: 'ai-tutor', name: 'CodeTrace', version: 1 };

function choiceDocument(overrides: Partial<LearningDocument> = {}): LearningDocument {
  return {
    version: 1,
    occurrenceId: 'occurrence-1',
    blocks: [
      { id: 'block-markdown', kind: 'markdown', text: 'Which term grows more slowly?' },
      { id: 'block-choice', kind: 'choice', label: 'Choose one', options: choiceOptions },
      { id: 'block-submit', kind: 'submit' },
    ],
    ...overrides,
  };
}

function orderingDocument(): LearningDocument {
  return {
    version: 1,
    occurrenceId: 'occurrence-ordering',
    blocks: [
      {
        id: 'block-ordering',
        kind: 'ordering',
        label: 'Order from first to last',
        options: [
          { id: 'o-a', label: 'First step' },
          { id: 'o-b', label: 'Second step' },
          { id: 'o-c', label: 'Third step' },
        ],
        widget: orderingWidget,
      },
      { id: 'block-submit', kind: 'submit' },
    ],
  };
}

function matchingDocument(): LearningDocument {
  return {
    version: 1,
    occurrenceId: 'occurrence-matching',
    blocks: [
      {
        id: 'block-matching',
        kind: 'matching',
        label: 'Match each operation',
        options: [
          { id: 'l-push', label: 'push' },
          { id: 'l-pop', label: 'pop' },
        ],
        targets: [
          { id: 't-lifo', label: 'Last in, first out' },
          { id: 't-fifo', label: 'First in, first out' },
        ],
        widget: matchingWidget,
      },
      { id: 'block-submit', kind: 'submit' },
    ],
  };
}

function multiChoiceDocument(): LearningDocument {
  return {
    version: 1,
    occurrenceId: 'occurrence-multi',
    blocks: [
      {
        id: 'block-multi',
        kind: 'multiChoice',
        label: 'Select the stable sorts',
        options: [
          { id: 'm-merge', label: 'Merge sort' },
          { id: 'm-heap', label: 'Heap sort' },
          { id: 'm-insertion', label: 'Insertion sort' },
        ],
      },
      { id: 'block-submit', kind: 'submit' },
    ],
  };
}

function inputDocument(kind: 'input' | 'answer'): LearningDocument {
  return {
    version: 1,
    occurrenceId: `occurrence-${kind}`,
    blocks: [
      { id: 'block-response', kind, label: 'Your response' },
      { id: 'block-submit', kind: 'submit' },
    ],
  };
}

function step(overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id: 'step-1',
    sessionId: 'session-1',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Asymptotics',
    topic: 'algorithms',
    prompt: 'Which term grows more slowly?',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

describe('learning document contract', () => {
  test('exports the exact block kinds and bounds', () => {
    expect(LEARNING_DOCUMENT_VERSION).toBe(1);
    expect(LEARNING_BLOCK_KINDS).toEqual([
      'markdown',
      'example',
      'hint',
      'reveal',
      'submit',
      'continue',
      'input',
      'answer',
      'choice',
      'multiChoice',
      'ordering',
      'matching',
      'codeTrace',
    ]);
    expect(LEARNING_DOCUMENT_MAX_BYTES).toBe(32 * 1024);
    expect(LEARNING_DOCUMENT_MAX_NODES).toBe(64);
    expect(LEARNING_DOCUMENT_MAX_DEPTH).toBe(6);
    expect(LEARNING_INPUT_MAX_LENGTH).toBe(256);
    expect(LEARNING_ANSWER_MAX_LENGTH).toBe(4096);
    expect(LEARNING_BLOCK_OPTIONS_MAX).toBe(8);
    expect(LEARNING_WIDGETS_MAX_COUNT).toBe(32);
  });

  test('round-trips every normalized block kind and keeps mutable array types', () => {
    const documents: LearningDocument[] = [
      {
        version: 1,
        occurrenceId: 'occ-content',
        blocks: [
          { id: 'b-md', kind: 'markdown', text: 'Explanation with $x^2$.' },
          { id: 'b-example', kind: 'example', text: 'Worked example.' },
          { id: 'b-hint', kind: 'hint' },
          { id: 'b-reveal', kind: 'reveal' },
          {
            id: 'b-code',
            kind: 'codeTrace',
            label: 'Trace the callbacks',
            text: 'queue.push(task);\nqueue.shift();',
            widget: codeTraceWidget,
          },
          { id: 'b-continue', kind: 'continue' },
          { id: 'b-choice', kind: 'choice', label: 'Choose one', options: choiceOptions },
          { id: 'b-submit', kind: 'submit' },
        ],
      },
      orderingDocument(),
      matchingDocument(),
      multiChoiceDocument(),
      inputDocument('input'),
      inputDocument('answer'),
    ];

    for (const document of documents) {
      expect(LearningDocumentSchema.parse(document)).toEqual(document);
    }

    const parsed = LearningDocumentSchema.parse(choiceDocument());
    expectTypeOf(parsed.blocks).toEqualTypeOf<LearningBlock[]>();
    expectTypeOf<LearningDocument['blocks']>().toEqualTypeOf<LearningBlock[]>();
    parsed.blocks.push({ id: 'b-tail', kind: 'markdown', text: 'Still mutable.' });
    expect(parsed.blocks).toHaveLength(4);

    const parsedStep = StudyStepSchema.parse(
      step({
        phase: 'discussing',
        answer: '2. $\\log n$',
        selection: ['opt-log'],
        tutorRequest: {
          messageId: 'assistant-1',
          callId: 'call-1',
          modelId: encodedModelId,
          document: choiceDocument(),
        },
      }),
    );
    expectTypeOf(parsedStep.selection).toEqualTypeOf<string[] | undefined>();
    parsedStep.selection?.push('opt-linear');
    expect(parsedStep.selection).toEqual(['opt-log', 'opt-linear']);
  });

  test('enforces strict shapes, lowercase kinds, required labels and widget refs', () => {
    const document = choiceDocument();
    const rejected: unknown[] = [
      { ...document, extra: true },
      { ...document, version: 2 },
      { ...document, version: '1' },
      { ...document, occurrenceId: '' },
      { ...document, occurrenceId: 'occ\n' },
      { ...document, blocks: [] },
      { ...document, blocks: 'blocks' },
      choiceDocument({ blocks: [{ id: 'b1', kind: 'markdown', text: 'Hi', extra: 1 } as never] }),
      choiceDocument({
        blocks: [{ id: 'b1', kind: 'Choice', label: 'x', options: choiceOptions } as never],
      }),
      choiceDocument({ blocks: [{ id: 'b1', kind: 'markdown', text: ' ' }] }),
      choiceDocument({ blocks: [{ id: 'b1', kind: 'markdown', text: 'x\0' }] }),
      choiceDocument({ blocks: [{ id: 'b1', kind: 'input' } as never] }),
      choiceDocument({ blocks: [{ id: 'b1', kind: 'answer', label: '' }] }),
      choiceDocument({ blocks: [{ id: 'b1', kind: 'input', label: '   ' }] }),
      choiceDocument({
        blocks: [
          {
            id: 'b-choice',
            kind: 'choice',
            label: 'Pick',
            options: choiceOptions.map((option) => ({ ...option, hidden: true })) as never,
          },
          { id: 'b-submit', kind: 'submit' },
        ],
      }),
      choiceDocument({
        blocks: [
          {
            id: 'b-choice',
            kind: 'choice',
            label: 'Pick',
            options: [{ id: 'a', label: 'A' }],
          },
          { id: 'b-submit', kind: 'submit' },
        ],
      }),
      choiceDocument({
        blocks: [
          {
            id: 'b-ordering',
            kind: 'ordering',
            label: 'Order',
            options: choiceOptions,
          } as never,
        ],
      }),
      choiceDocument({
        blocks: [
          {
            id: 'b-matching',
            kind: 'matching',
            label: 'Match',
            options: choiceOptions,
            targets: choiceOptions,
            widget: { ...matchingWidget, version: 2 } as never,
          },
        ],
      }),
      choiceDocument({
        blocks: [
          {
            id: 'b-code',
            kind: 'codeTrace',
            label: 'Trace',
            text: 'const x = 1;',
            widget: { owner: 'AI_TUTOR', name: 'CodeTrace', version: 1 },
          },
        ],
      }),
    ];
    for (const candidate of rejected) {
      expect(LearningDocumentSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
        false,
      );
    }
  });

  test('rejects duplicate ids, duplicate options and duplicate matching targets', () => {
    const duplicateBlock = choiceDocument({
      blocks: [
        { id: 'same', kind: 'markdown', text: 'One' },
        { id: 'same', kind: 'markdown', text: 'Two' },
      ],
    });
    const duplicateOptions = choiceDocument({
      blocks: [
        {
          id: 'b-choice',
          kind: 'choice',
          label: 'Pick',
          options: [
            { id: 'same-option', label: 'A' },
            { id: 'same-option', label: 'B' },
          ],
        },
        { id: 'b-submit', kind: 'submit' },
      ],
    });
    const duplicateTargets = matchingDocument();
    const matchingBlock = duplicateTargets.blocks[0];
    if (matchingBlock?.kind !== 'matching') throw new Error('fixture mismatch');
    matchingBlock.targets = [
      { id: 'same-target', label: 'One' },
      { id: 'same-target', label: 'Two' },
    ];
    const crossedTarget = matchingDocument();
    const crossedBlock = crossedTarget.blocks[0];
    if (crossedBlock?.kind !== 'matching') throw new Error('fixture mismatch');
    crossedBlock.targets = [
      { id: 'l-push', label: 'Duplicate left id' },
      { id: 't-fifo', label: 'FIFO' },
    ];
    const mismatchedTargets = matchingDocument();
    const mismatchedBlock = mismatchedTargets.blocks[0];
    if (mismatchedBlock?.kind !== 'matching') throw new Error('fixture mismatch');
    mismatchedBlock.targets = [{ id: 't-lifo', label: 'Last in, first out' }];
    const blockOptionCollision = choiceDocument({
      blocks: [
        { id: 'shared-id', kind: 'markdown', text: 'Collision.' },
        {
          id: 'b-choice',
          kind: 'choice',
          label: 'Pick',
          options: [
            { id: 'shared-id', label: 'A' },
            { id: 'b', label: 'B' },
          ],
        },
        { id: 'b-submit', kind: 'submit' },
      ],
    });

    for (const candidate of [
      duplicateBlock,
      duplicateOptions,
      duplicateTargets,
      crossedTarget,
      mismatchedTargets,
      blockOptionCollision,
    ]) {
      expect(LearningDocumentSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('rejects duplicate host actions', () => {
    for (const duplicated of ['hint', 'reveal', 'continue'] as const) {
      expect(
        LearningDocumentSchema.safeParse({
          version: 1,
          occurrenceId: `occ-duplicate-${duplicated}`,
          blocks: [
            { id: `b-${duplicated}-1`, kind: duplicated },
            { id: `b-${duplicated}-2`, kind: duplicated },
          ],
        }).success,
        duplicated,
      ).toBe(false);
    }
  });

  test('requires one response group and one submit together', () => {
    const responseWithoutSubmit = choiceDocument({
      blocks: [{ id: 'b-choice', kind: 'choice', label: 'Pick', options: choiceOptions }],
    });
    const submitWithoutResponse = choiceDocument({
      blocks: [{ id: 'b-submit', kind: 'submit' }],
    });
    const twoResponses = choiceDocument({
      blocks: [
        { id: 'b-choice', kind: 'choice', label: 'Pick', options: choiceOptions },
        { id: 'b-input', kind: 'input', label: 'Explain' },
        { id: 'b-submit', kind: 'submit' },
      ],
    });
    const twoSubmits = choiceDocument({
      blocks: [
        { id: 'b-choice', kind: 'choice', label: 'Pick', options: choiceOptions },
        { id: 'b-submit-1', kind: 'submit' },
        { id: 'b-submit-2', kind: 'submit' },
      ],
    });
    for (const candidate of [
      responseWithoutSubmit,
      submitWithoutResponse,
      twoResponses,
      twoSubmits,
    ]) {
      expect(LearningDocumentSchema.safeParse(candidate).success).toBe(false);
    }
    expect(
      LearningDocumentSchema.safeParse({
        version: 1,
        occurrenceId: 'occ-content-only',
        blocks: [
          { id: 'b-md', kind: 'markdown', text: 'Read only.' },
          { id: 'b-continue', kind: 'continue' },
        ],
      }).success,
    ).toBe(true);
  });

  test('caps node count and serialized UTF-8 bytes', () => {
    const maxBlocks = Array.from({ length: LEARNING_DOCUMENT_MAX_NODES - 1 }, (_, index) => ({
      id: `block-${index}`,
      kind: 'markdown' as const,
      text: 'x',
    }));
    expect(
      LearningDocumentSchema.safeParse({
        version: 1,
        occurrenceId: 'occ-max-nodes',
        blocks: maxBlocks,
      }).success,
    ).toBe(true);
    expect(
      LearningDocumentSchema.safeParse({
        version: 1,
        occurrenceId: 'occ-too-many-nodes',
        blocks: [...maxBlocks, { id: 'block-extra', kind: 'markdown', text: 'x' }],
      }).success,
    ).toBe(false);

    const largeBlocks = Array.from({ length: 9 }, (_, index) => ({
      id: `large-${index}`,
      kind: 'markdown' as const,
      text: 'a'.repeat(4000),
    }));
    expect(
      LearningDocumentSchema.safeParse({
        version: 1,
        occurrenceId: 'occ-too-large',
        blocks: largeBlocks,
      }).success,
    ).toBe(false);
    expect(
      LearningDocumentSchema.safeParse({
        version: 1,
        occurrenceId: 'occ-multibyte-large',
        blocks: [
          {
            id: 'large-multibyte',
            kind: 'markdown',
            text: 'é'.repeat(4096),
          },
          {
            id: 'large-multibyte-2',
            kind: 'markdown',
            text: 'é'.repeat(4096),
          },
          {
            id: 'large-multibyte-3',
            kind: 'markdown',
            text: 'é'.repeat(4096),
          },
          {
            id: 'large-multibyte-4',
            kind: 'markdown',
            text: 'é'.repeat(4096),
          },
        ],
      }).success,
    ).toBe(false);
  });

  test('document only travels on tutor requests, never on tutor effects', () => {
    const request = {
      messageId: 'assistant-1',
      callId: 'call-1',
      modelId: encodedModelId,
      document: choiceDocument(),
    };
    expect(StudyTutorRequestSchema.parse(request)).toEqual(request);
    expect(
      StudyTutorRequestSchema.safeParse({
        ...request,
        document: { ...choiceDocument(), extra: true },
      }).success,
    ).toBe(false);
    expect(
      TutorPresentEffectSchema.safeParse({
        kind: 'present',
        stepId: 'step-1',
        revision: 1,
        mode: 'question',
        text: 'Which term grows more slowly?',
        assisted: false,
        document: choiceDocument(),
      }).success,
    ).toBe(false);
    const contentOnly: LearningDocument = {
      version: 1,
      occurrenceId: 'occ-content-only',
      blocks: [
        { id: 'b-md', kind: 'markdown', text: 'Read only.' },
        { id: 'b-continue', kind: 'continue' },
      ],
    };
    expect(StudyTutorRequestSchema.safeParse({ ...request, document: contentOnly }).success).toBe(
      false,
    );
    expect(
      StudyStepSchema.safeParse(
        step({
          tutorRequest: {
            messageId: 'assistant-1',
            callId: 'call-1',
            modelId: encodedModelId,
            document: contentOnly,
          },
        }),
      ).success,
    ).toBe(false);
  });
});

describe('learning document readable projections', () => {
  test('derives canonical answers from opaque option ids', () => {
    const choice = choiceDocument();
    expect(learningAnswer(choice, ['opt-log'])).toBe('2. $\\log n$');
    expect(learningAnswer(choice, [])).toBeUndefined();
    expect(learningAnswer(choice, ['opt-log', 'opt-linear'])).toBeUndefined();
    expect(learningAnswer(choice, ['opt-log', 'opt-log'])).toBeUndefined();
    expect(learningAnswer(choice, ['missing'])).toBeUndefined();

    const multi = multiChoiceDocument();
    expect(learningAnswer(multi, ['m-insertion', 'm-merge'])).toBe(
      '1. Merge sort\n3. Insertion sort',
    );
    expect(learningAnswer(multi, ['m-merge', 'm-merge'])).toBeUndefined();
    expect(learningAnswer(multi, ['missing'])).toBeUndefined();

    const ordering = orderingDocument();
    expect(learningAnswer(ordering, ['o-c', 'o-a', 'o-b'])).toBe(
      '1. Third step\n2. First step\n3. Second step',
    );
    expect(learningAnswer(ordering, ['o-c', 'o-a'])).toBeUndefined();
    expect(learningAnswer(ordering, ['o-c', 'o-a', 'o-a'])).toBeUndefined();
    expect(learningAnswer(ordering, ['o-c', 'o-a', 'missing'])).toBeUndefined();

    const matching = matchingDocument();
    expect(learningAnswer(matching, ['t-fifo', 't-lifo'])).toBe(
      '1. push -> 2. First in, first out\n2. pop -> 1. Last in, first out',
    );
    expect(learningAnswer(matching, ['t-fifo'])).toBeUndefined();
    expect(learningAnswer(matching, ['t-fifo', 't-fifo'])).toBeUndefined();
    expect(learningAnswer(matching, ['t-fifo', 'missing'])).toBeUndefined();

    expect(learningAnswer(inputDocument('input'), ['anything'])).toBeUndefined();
    expect(
      learningAnswer(
        {
          version: 1,
          occurrenceId: 'occ-no-response',
          blocks: [{ id: 'b-md', kind: 'markdown', text: 'No response.' }],
        },
        ['anything'],
      ),
    ).toBeUndefined();
    expect(
      learningAnswer(
        {
          version: 1,
          occurrenceId: 'occ-two-responses',
          blocks: [
            { id: 'b-choice', kind: 'choice', label: 'One', options: choiceOptions },
            { id: 'b-multi', kind: 'multiChoice', label: 'Two', options: choiceOptions },
            { id: 'b-submit', kind: 'submit' },
          ],
        },
        ['opt-log'],
      ),
    ).toBeUndefined();
  });

  test('rejects derived answers beyond the stored answer cap', () => {
    const exact = 'x'.repeat(LEARNING_ANSWER_MAX_LENGTH - 3);
    const withinCap = choiceDocument({
      blocks: [
        {
          id: 'b-choice',
          kind: 'choice',
          label: 'Pick',
          options: [
            { id: 'a', label: 'short' },
            { id: 'b', label: exact },
          ],
        },
        { id: 'b-submit', kind: 'submit' },
      ],
    });
    expect(LearningDocumentSchema.safeParse(withinCap).success).toBe(true);
    const chosen = choiceDocument({
      blocks: [
        {
          id: 'b-choice',
          kind: 'choice',
          label: 'Pick',
          options: [
            { id: 'a', label: 'short' },
            { id: 'b', label: exact },
          ],
        },
        { id: 'b-submit', kind: 'submit' },
      ],
    });
    expect(learningAnswer(chosen, ['b'])?.length).toBe(LEARNING_ANSWER_MAX_LENGTH);

    const beyondCap = choiceDocument({
      blocks: [
        {
          id: 'b-choice',
          kind: 'choice',
          label: 'Pick',
          options: [
            { id: 'a', label: 'short' },
            { id: 'b', label: `${exact}x` },
          ],
        },
        { id: 'b-submit', kind: 'submit' },
      ],
    });
    expect(learningAnswer(beyondCap, ['b'])).toBeUndefined();
    expect(LearningDocumentSchema.safeParse(beyondCap).success).toBe(false);
  });

  test('rejects response groups whose legitimate selections exceed the answer cap', () => {
    const longLabel = 'x'.repeat(2000);
    const unsubmitable: LearningDocument[] = [
      multiChoiceDocument(),
      orderingDocument(),
      matchingDocument(),
    ];
    const multi = unsubmitable[0]!;
    const multiBlock = multi.blocks[0];
    if (multiBlock?.kind !== 'multiChoice') throw new Error('fixture mismatch');
    multiBlock.options = multiBlock.options.map((option) => ({ ...option, label: longLabel }));

    const ordering = unsubmitable[1]!;
    const orderingBlock = ordering.blocks[0];
    if (orderingBlock?.kind !== 'ordering') throw new Error('fixture mismatch');
    orderingBlock.options = orderingBlock.options.map((option) => ({
      ...option,
      label: longLabel,
    }));

    const matching = unsubmitable[2]!;
    const matchingBlock = matching.blocks[0];
    if (matchingBlock?.kind !== 'matching') throw new Error('fixture mismatch');
    matchingBlock.options = matchingBlock.options.map((option) => ({
      ...option,
      label: 'l'.repeat(1200),
    }));
    matchingBlock.targets = matchingBlock.targets.map((target) => ({
      ...target,
      label: 't'.repeat(1200),
    }));

    for (const candidate of unsubmitable) {
      expect(LearningDocumentSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('produces readable inert text with options and without opaque ids or widget metadata', () => {
    const document: LearningDocument = {
      version: 1,
      occurrenceId: 'occ-hidden-value',
      blocks: [
        { id: 'bid-hidden-markdown', kind: 'markdown', text: 'Read **this** first.' },
        { id: 'bid-hidden-example', kind: 'example', text: 'Example body.' },
        { id: 'bid-hidden-hint', kind: 'hint' },
        { id: 'bid-hidden-reveal', kind: 'reveal' },
        {
          id: 'bid-hidden-choice',
          kind: 'choice',
          label: 'Choose the answer',
          options: [
            { id: 'oid-hidden-a', label: 'Option Alpha' },
            { id: 'oid-hidden-b', label: 'Option Beta' },
          ],
        },
        { id: 'bid-hidden-submit', kind: 'submit' },
        { id: 'bid-hidden-continue', kind: 'continue' },
        {
          id: 'bid-hidden-code',
          kind: 'codeTrace',
          label: 'Trace code',
          text: '<script>never runs</script>',
          widget: { owner: 'widgetownerhidden', name: 'WidgetNameHidden', version: 1 },
        },
      ],
    };
    const text = learningDocumentText(document);
    expect(text).toContain('Read **this** first.');
    expect(text).toContain('Example body.');
    expect(text).toContain('Hint');
    expect(text).toContain('Reveal reference');
    expect(text).toContain('Choose the answer');
    expect(text).toContain('1. Option Alpha');
    expect(text).toContain('2. Option Beta');
    expect(text).toContain('Submit');
    expect(text).toContain('Continue');
    expect(text).toContain('Trace code');
    expect(text).toContain('<script>never runs</script>');
    for (const hidden of [
      'occ-hidden-value',
      'bid-hidden-',
      'oid-hidden-',
      'widgetownerhidden',
      'WidgetNameHidden',
    ]) {
      expect(text).not.toContain(hidden);
    }

    const matchingText = learningDocumentText(matchingDocument());
    expect(matchingText).toContain('Match each operation');
    expect(matchingText).toContain('Left 1. push');
    expect(matchingText).toContain('Left 2. pop');
    expect(matchingText).toContain('Target 1. Last in, first out');
    expect(matchingText).toContain('Target 2. First in, first out');
    expect(matchingText).not.toContain('l-push');
    expect(matchingText).not.toContain('t-lifo');
    expect(matchingText).not.toContain('ai-tutor');

    const orderingText = learningDocumentText(orderingDocument());
    expect(orderingText).toContain('1. First step');
    expect(orderingText).not.toContain('o-a');
    expect(orderingText).not.toContain('Ordering');
  });
});

describe('study selection, widget and access schema integration', () => {
  test('validates stored step selection against its document and derived answer', () => {
    const valid = step({
      phase: 'awaiting_assessment',
      answer: '2. $\\log n$',
      selection: ['opt-log'],
      tutorRequest: {
        messageId: 'assistant-1',
        callId: 'call-1',
        modelId: encodedModelId,
        document: choiceDocument(),
      },
    });
    expect(StudyStepSchema.parse(valid)).toEqual(valid);

    const request = valid.tutorRequest!;
    const invalid: unknown[] = [
      step({ selection: ['opt-log'] }),
      step({
        phase: 'awaiting_assessment',
        answer: '2. $\\log n$',
        selection: ['missing'],
        tutorRequest: request,
      }),
      step({
        phase: 'awaiting_assessment',
        answer: '2. $\\log n$',
        selection: ['opt-log', 'opt-log'],
        tutorRequest: request,
      }),
      step({
        phase: 'awaiting_assessment',
        answer: '1. $n$',
        selection: ['opt-log'],
        tutorRequest: request,
      }),
      step({
        phase: 'awaiting_answer',
        selection: ['opt-log'],
        tutorRequest: request,
      }),
      step({
        phase: 'awaiting_assessment',
        answer: '2. $\\log n$',
        selection: ['opt-log'],
        tutorRequest: { ...request, document: inputDocument('input') },
      }),
      step({
        readOnly: true,
        phase: 'awaiting_assessment',
        answer: '2. $\\log n$',
        selection: ['opt-log'],
      }),
      step({
        phase: 'awaiting_assessment',
        answer: 'Response',
        selection: [],
        tutorRequest: request,
      }),
      step({
        phase: 'awaiting_assessment',
        answer: 'Response',
        selection: Array.from({ length: 9 }, (_, index) => `id-${index}`),
        tutorRequest: request,
      }),
    ];
    for (const candidate of invalid) {
      expect(StudyStepSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(false);
    }
  });

  test('study answer actions send empty answers for selections and reject paid review', () => {
    const base = {
      sessionId: 'session-1',
      operationId: 'op-1',
      stepId: 'step-1',
      revision: 1,
      kind: 'answer' as const,
    };
    expect(StudyActionSchema.parse({ ...base, answer: '', selection: ['opt-log'] })).toMatchObject({
      answer: '',
      selection: ['opt-log'],
    });
    expect(
      StudyActionSchema.parse({
        ...base,
        answer: '',
        selection: ['opt-log'],
        reviewModelId: encodedModelId,
      }),
    ).toMatchObject({
      answer: '',
      selection: ['opt-log'],
      reviewModelId: encodedModelId,
    });
    expect(
      StudyActionSchema.parse({
        ...base,
        answer: 'Free text answer',
        reviewModelId: encodedModelId,
      }),
    ).toMatchObject({ answer: 'Free text answer' });

    const invalid: unknown[] = [
      { ...base, answer: 'not empty', selection: ['opt-log'] },
      { ...base, answer: '', selection: [] },
      { ...base, answer: '', selection: ['opt-log', 'opt-log'] },
      { ...base, answer: '', selection: Array.from({ length: 9 }, (_, index) => `id-${index}`) },
      { ...base, answer: '', selection: ['bad\nid'] },
    ];
    for (const candidate of invalid) {
      expect(StudyActionSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(false);
    }
  });

  test('chat tutor turns carry optional widget lists only on conversation turns', () => {
    const conversation = { intent: 'conversation' as const };
    expect(ChatTurnTutorSchema.parse(conversation)).toEqual(conversation);
    const withWidgets = {
      ...conversation,
      widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Matching@1', 'ai-tutor/CodeTrace@1'],
    };
    expect(ChatTurnTutorSchema.parse(withWidgets)).toEqual(withWidgets);

    const response = {
      intent: 'response' as const,
      stepId: 'step-1',
      revision: 1,
      operationId: 'op-1',
    };
    const invalid: unknown[] = [
      { ...response, widgets: ['ai-tutor/Ordering@1'] },
      { ...conversation, widgets: [] },
      { ...conversation, widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Ordering@1'] },
      { ...conversation, widgets: ['ai-tutor/Ordering'] },
      { ...conversation, widgets: ['AI_TUTOR/Ordering@1'] },
      { ...conversation, widgets: ['ai-tutor/Ordering@0'] },
      { ...conversation, widgets: ['ai-tutor/Ordering@1/extra'] },
      { ...conversation, widgets: ['a'.repeat(200)] },
      {
        ...conversation,
        widgets: Array.from(
          { length: LEARNING_WIDGETS_MAX_COUNT + 1 },
          (_, index) => `owner/Name${index}@1`,
        ),
      },
    ];
    for (const candidate of invalid) {
      expect(ChatTurnTutorSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
        false,
      );
    }
  });

  test('tutor access exposes widgets and explicit discovery grants', () => {
    const access: TutorAccess = {
      enabled: true,
      available: true,
      discoverWidgets: true,
      widgets: ['ai-tutor/Ordering@1'],
    };
    expect(TutorAccessSchema.parse(access)).toEqual(access);
    expect(TutorAccessSchema.parse({ enabled: false, available: false })).toEqual({
      enabled: false,
      available: false,
    });
    expect(
      SetTutorAccessArgsSchema.parse({
        modelId: encodedModelId,
        enabled: true,
        discoverWidgets: true,
      }),
    ).toEqual({
      modelId: encodedModelId,
      enabled: true,
      discoverWidgets: true,
    });
    expect(
      SetTutorAccessArgsSchema.parse({
        modelId: encodedModelId,
        enabled: false,
        discoverWidgets: false,
      }),
    ).toEqual({
      modelId: encodedModelId,
      enabled: false,
      discoverWidgets: false,
    });

    const invalidAccess: unknown[] = [
      { enabled: false, available: false, discoverWidgets: true },
      { enabled: true, available: true, widgets: ['ai-tutor/Ordering@1'] },
      {
        enabled: true,
        available: true,
        discoverWidgets: false,
        widgets: ['ai-tutor/Ordering@1'],
      },
      { enabled: false, available: false, discoverWidgets: true, widgets: ['ai-tutor/Ordering@1'] },
      { enabled: true, available: true, widgets: [] },
      { enabled: true, available: true, widgets: ['ai-tutor/Ordering@1', 'ai-tutor/Ordering@1'] },
      { enabled: true, available: true, widgets: ['not-a-widget'] },
      { enabled: true, available: true, discoverWidgets: 'yes' },
      { enabled: true, available: true, extra: true },
    ];
    for (const candidate of invalidAccess) {
      expect(TutorAccessSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(false);
    }

    const invalidSet: unknown[] = [
      { modelId: encodedModelId, enabled: false, discoverWidgets: true },
      { modelId: encodedModelId, discoverWidgets: true },
      { modelId: encodedModelId, enabled: true, discoverWidgets: 'yes' },
      { modelId: encodedModelId, enabled: true, extra: true },
    ];
    for (const candidate of invalidSet) {
      expect(SetTutorAccessArgsSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
        false,
      );
    }
  });
});
