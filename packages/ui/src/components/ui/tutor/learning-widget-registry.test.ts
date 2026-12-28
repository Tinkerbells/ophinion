import {
  FIRST_PARTY_LEARNING_WIDGETS,
  isApprovedLearningWidgetEvent,
  learningWidgetReference,
  type LearningWidgetBlockView,
  type LearningWidgetContribution,
} from '@ophinion/plugin-sdk/client';
import { describe, expect, test } from 'vitest';

import {
  learningWidgetRegistry,
  selectionChangeEvent,
  supportedLearningWidgets,
} from './learning-widget-registry';
import {
  learningWidgetAvailable,
  setMatchingTarget,
  validateLearningWidgetEmit,
  type LearningWidgetOptionView,
} from './learning-widget-model';

const leftOptions: readonly LearningWidgetOptionView[] = [
  { id: 'item-array', label: 'Array lookup' },
  { id: 'item-tree', label: 'Balanced tree lookup' },
];

const targets: readonly LearningWidgetOptionView[] = [
  { id: 'target-one', label: 'O(1)' },
  { id: 'target-log', label: 'O(log n)' },
];

const orderingBlock: LearningWidgetBlockView = {
  id: 'order-1',
  kind: 'ordering',
  label: 'Order the steps',
  options: [
    { id: 'linear', label: 'linear' },
    { id: 'log', label: 'log' },
    { id: 'constant', label: 'constant' },
  ],
  widget: { owner: 'ai-tutor', name: 'Ordering', version: 1 },
};

const matchingBlock: LearningWidgetBlockView = {
  id: 'match-1',
  kind: 'matching',
  label: 'Match the terms',
  options: leftOptions,
  targets,
  widget: { owner: 'ai-tutor', name: 'Matching', version: 1 },
};

function firstParty(kind: LearningWidgetContribution['kind']): LearningWidgetContribution {
  const contribution = FIRST_PARTY_LEARNING_WIDGETS.find((widget) => widget.kind === kind);
  if (contribution === undefined) throw new Error(`Missing first-party ${kind} widget`);
  return contribution;
}

describe('learning widget client registry', () => {
  test('supported references follow registry registration and disposal', () => {
    const descriptor = firstParty('ordering');
    const reference = learningWidgetReference(descriptor);
    expect(supportedLearningWidgets).not.toContain(reference);

    const dispose = learningWidgetRegistry.register(descriptor, () => null);
    try {
      expect(supportedLearningWidgets).toContain(reference);
      expect(learningWidgetRegistry.resolve(reference)).toMatchObject({ available: true });
      expect(learningWidgetAvailable('ordering', descriptor, [reference])).toBe(true);
      expect(learningWidgetAvailable('ordering', descriptor, [])).toBe(false);
      expect(learningWidgetAvailable('matching', descriptor, [reference])).toBe(false);
    } finally {
      dispose();
    }
    expect(learningWidgetAvailable('ordering', descriptor, [reference])).toBe(false);

    expect(supportedLearningWidgets).not.toContain(reference);
    expect(learningWidgetRegistry.resolve(reference)).toMatchObject({
      available: false,
      reason: 'unavailable',
    });
  });

  test('resolution is reference based and supports non-first-party components', () => {
    const custom: LearningWidgetContribution = {
      owner: 'demo',
      name: 'Pairing',
      version: 1,
      kind: 'matching',
      description: 'Pair each item with a target.',
      example: '<Matching><Option id="a">A</Option><Option id="b">B</Option></Matching>',
      events: ['selection.change'],
      fallback: 'Pair the items manually.',
    };
    const component = () => null;
    const dispose = learningWidgetRegistry.register(custom, component);
    try {
      const reference = learningWidgetReference(custom);
      expect(supportedLearningWidgets).toContain(reference);
      const resolution = learningWidgetRegistry.resolve(reference);
      expect(resolution.available).toBe(true);
      if (resolution.available) {
        expect(resolution.entry.component).toBe(component);
        expect(resolution.entry.contribution).toEqual(custom);
      }
    } finally {
      dispose();
    }
  });

  test('incompatible versions resolve unavailable without aliasing', () => {
    const resolution = learningWidgetRegistry.resolve('demo/Pairing@2', {
      fallback: 'Pair the items manually.',
    });
    expect(resolution).toMatchObject({
      available: false,
      reason: 'incompatible',
      fallback: 'Pair the items manually.',
    });
  });

  test('partial matching selections with an empty placeholder pass SDK event approval', () => {
    const matching = firstParty('matching');
    const partial = setMatchingTarget(leftOptions, targets, [], 1, 'target-log');
    expect(partial).toEqual(['', 'target-log']);
    const event = selectionChangeEvent(partial ?? []);
    expect(event).toEqual({ type: 'selection.change', selection: ['', 'target-log'] });
    expect(isApprovedLearningWidgetEvent(matching, event)).toBe(true);
  });

  test('code trace has no approved selection event', () => {
    const codeTrace = firstParty('codeTrace');
    expect(isApprovedLearningWidgetEvent(codeTrace, selectionChangeEvent(['target-log']))).toBe(
      false,
    );
  });

  test('re-registering after disposal produces a new entry object', () => {
    const contribution: LearningWidgetContribution = {
      owner: 'demo',
      name: 'Swapper',
      version: 1,
      kind: 'ordering',
      description: 'Arrange items.',
      example: '<Ordering><Option id="a">A</Option></Ordering>',
      events: ['selection.change'],
      fallback: 'List the items in order.',
    };
    const reference = learningWidgetReference(contribution);
    const firstDispose = learningWidgetRegistry.register(contribution, () => null);
    const firstEntry = learningWidgetRegistry.get(reference);
    expect(firstEntry).toBeDefined();
    firstDispose();
    expect(learningWidgetRegistry.get(reference)).toBeUndefined();

    const secondDispose = learningWidgetRegistry.register(contribution, () => null);
    try {
      const secondEntry = learningWidgetRegistry.get(reference);
      expect(secondEntry).toBeDefined();
      expect(secondEntry).not.toBe(firstEntry);
    } finally {
      secondDispose();
    }
  });
});

describe('learning widget emit validation', () => {
  const orderingGuard = {
    disabled: false,
    activeEntry: true,
    descriptor: firstParty('ordering'),
  };
  const matchingGuard = {
    disabled: false,
    activeEntry: true,
    descriptor: firstParty('matching'),
  };

  test('accepts a full ordering permutation and returns a bounded copy', () => {
    const event = {
      type: 'selection.change',
      selection: ['constant', 'linear', 'log'],
    };
    const result = validateLearningWidgetEmit(orderingBlock, event, orderingGuard);
    expect(result).toEqual(['constant', 'linear', 'log']);
    expect(result).not.toBe(event.selection);
    event.selection.push('linear');
    expect(result).toEqual(['constant', 'linear', 'log']);
  });

  test('refuses ordering events unless they are full permutations of known unique IDs', () => {
    for (const selection of [
      ['linear', 'log'],
      ['linear', 'linear', 'log'],
      ['linear', 'log', 'constant', 'extra'],
      ['linear', 'log', 'unknown'],
      ['linear', 'log', 4],
      'linear,log,constant',
    ]) {
      expect(
        validateLearningWidgetEmit(
          orderingBlock,
          { type: 'selection.change', selection },
          orderingGuard,
        ),
      ).toBeNull();
    }
  });

  test('accepts aligned partial matching selections with empty placeholders', () => {
    expect(
      validateLearningWidgetEmit(
        matchingBlock,
        { type: 'selection.change', selection: ['', 'target-log'] },
        matchingGuard,
      ),
    ).toEqual(['', 'target-log']);
    expect(
      validateLearningWidgetEmit(
        matchingBlock,
        { type: 'selection.change', selection: ['', ''] },
        matchingGuard,
      ),
    ).toEqual(['', '']);
    expect(
      validateLearningWidgetEmit(
        matchingBlock,
        { type: 'selection.change', selection: ['target-one', 'target-log'] },
        matchingGuard,
      ),
    ).toEqual(['target-one', 'target-log']);
  });

  test('refuses malformed matching selections with duplicates or unknown targets', () => {
    for (const selection of [
      ['target-one'],
      ['target-one', 'target-one'],
      ['target-one', 'unknown'],
      [1, 'target-log'],
      'target-one,target-log',
    ]) {
      expect(
        validateLearningWidgetEmit(
          matchingBlock,
          { type: 'selection.change', selection },
          matchingGuard,
        ),
      ).toBeNull();
    }
  });

  test('refuses disabled, inactive, unapproved and malformed events', () => {
    const validEvent = {
      type: 'selection.change',
      selection: ['constant', 'linear', 'log'],
    };
    expect(
      validateLearningWidgetEmit(orderingBlock, validEvent, {
        ...orderingGuard,
        disabled: true,
      }),
    ).toBeNull();
    expect(
      validateLearningWidgetEmit(orderingBlock, validEvent, {
        ...orderingGuard,
        activeEntry: false,
      }),
    ).toBeNull();
    expect(
      validateLearningWidgetEmit(orderingBlock, validEvent, {
        ...orderingGuard,
        descriptor: firstParty('codeTrace'),
      }),
    ).toBeNull();
    expect(
      validateLearningWidgetEmit(
        orderingBlock,
        { type: 'other', selection: ['constant', 'linear', 'log'] },
        orderingGuard,
      ),
    ).toBeNull();
    expect(validateLearningWidgetEmit(orderingBlock, null, orderingGuard)).toBeNull();
  });

  test('rejects oversized selections before reading entries', () => {
    function oversizedSelection(): unknown[] {
      const selection = new Array<unknown>(100_000);
      Object.defineProperty(selection, 0, {
        get() {
          throw new Error('Selection entry read before bound check.');
        },
      });
      return selection;
    }

    expect(
      validateLearningWidgetEmit(
        orderingBlock,
        { type: 'selection.change', selection: oversizedSelection() },
        orderingGuard,
      ),
    ).toBeNull();
    expect(
      validateLearningWidgetEmit(
        matchingBlock,
        { type: 'selection.change', selection: oversizedSelection() },
        matchingGuard,
      ),
    ).toBeNull();
  });
});
