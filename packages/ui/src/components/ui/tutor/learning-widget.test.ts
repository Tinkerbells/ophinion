import { describe, expect, test } from 'vitest';

import {
  keepOrderingSelection,
  learningWidgetLabel,
  matchingState,
  moveOrderingOption,
  orderingState,
  readableOptionLabel,
  setMatchingTarget,
  type LearningWidgetOptionView,
} from './learning-widget-model';
import { englishTranslate } from '../../../messages';

const orderingOptions: readonly LearningWidgetOptionView[] = [
  { id: 'linear', label: 'linear' },
  { id: 'log', label: 'log' },
  { id: 'constant', label: 'constant' },
];

const leftOptions: readonly LearningWidgetOptionView[] = [
  { id: 'item-array', label: 'Array lookup' },
  { id: 'item-tree', label: 'Balanced tree lookup' },
  { id: 'item-hash', label: 'Hash lookup' },
];

const targets: readonly LearningWidgetOptionView[] = [
  { id: 'target-n', label: 'O(n)' },
  { id: 'target-log', label: 'O(log n)' },
  { id: 'target-one', label: 'O(1)' },
];

describe('ordering widget state', () => {
  test('initial empty selection is the declared order but not a deliberate answer', () => {
    expect(orderingState(orderingOptions, [])).toEqual({
      order: ['linear', 'log', 'constant'],
      deliberate: false,
    });
  });

  test('explicit keep-order selection makes the declared order deliberate', () => {
    const kept = keepOrderingSelection(orderingOptions);
    expect(kept).toEqual(['linear', 'log', 'constant']);
    expect(orderingState(orderingOptions, kept)).toEqual({
      order: ['linear', 'log', 'constant'],
      deliberate: true,
    });
  });

  test('complete reorderings are deliberate and preserve option order', () => {
    expect(orderingState(orderingOptions, ['constant', 'linear', 'log'])).toEqual({
      order: ['constant', 'linear', 'log'],
      deliberate: true,
    });
  });

  test('unknown, duplicate and partial IDs are sanitized and never deliberate', () => {
    expect(orderingState(orderingOptions, ['log', 'missing', 'log'])).toEqual({
      order: ['log', 'linear', 'constant'],
      deliberate: false,
    });
    expect(orderingState(orderingOptions, ['log', 'linear', 'constant', 'constant'])).toEqual({
      order: ['log', 'linear', 'constant'],
      deliberate: false,
    });
  });

  test('moves an option one position without mutating the previous order', () => {
    const order = ['linear', 'log', 'constant'] as const;
    expect(moveOrderingOption(order, 'log', 'up')).toEqual(['log', 'linear', 'constant']);
    expect(moveOrderingOption(order, 'log', 'down')).toEqual(['linear', 'constant', 'log']);
    expect(order).toEqual(['linear', 'log', 'constant']);
  });

  test('boundary moves and unknown IDs do not change the order', () => {
    expect(moveOrderingOption(['linear', 'log'], 'linear', 'up')).toBeNull();
    expect(moveOrderingOption(['linear', 'log'], 'log', 'down')).toBeNull();
    expect(moveOrderingOption(['linear', 'log'], 'missing', 'up')).toBeNull();
  });
});

describe('matching widget state', () => {
  test('empty selection leaves every left unmatched and incomplete', () => {
    expect(matchingState(leftOptions, targets, [])).toEqual({
      matches: ['', '', ''],
      complete: false,
    });
  });

  test('one target per left in order is complete', () => {
    const selection = ['target-one', 'target-log', 'target-n'];
    expect(matchingState(leftOptions, targets, selection)).toEqual({
      matches: selection,
      complete: true,
    });
  });

  test('unknown targets and duplicate targets are cleared and leave a partial match', () => {
    expect(
      matchingState(leftOptions, targets, ['target-one', 'target-one', 'target-missing']),
    ).toEqual({
      matches: ['target-one', '', ''],
      complete: false,
    });
  });

  test('setting a target fills only that left and keeps a full-length selection', () => {
    expect(setMatchingTarget(leftOptions, targets, [], 1, 'target-log')).toEqual([
      '',
      'target-log',
      '',
    ]);
  });

  test('choosing a target already used by another left moves it', () => {
    const previous = ['target-one', 'target-log', ''];
    expect(setMatchingTarget(leftOptions, targets, previous, 1, 'target-one')).toEqual([
      '',
      'target-one',
      '',
    ]);
    expect(previous).toEqual(['target-one', 'target-log', '']);
  });

  test('clearing a target leaves that left unmatched', () => {
    const previous = ['target-one', 'target-log', 'target-n'];
    expect(setMatchingTarget(leftOptions, targets, previous, 1, '')).toEqual([
      'target-one',
      '',
      'target-n',
    ]);
  });

  test('invalid left indexes and unknown targets are rejected', () => {
    expect(setMatchingTarget(leftOptions, targets, [], -1, 'target-one')).toBeNull();
    expect(setMatchingTarget(leftOptions, targets, [], 3, 'target-one')).toBeNull();
    expect(setMatchingTarget(leftOptions, targets, [], 0, 'target-missing')).toBeNull();
  });
});

describe('learning widget labels', () => {
  test('blank option labels get a stable positional fallback', () => {
    expect(readableOptionLabel({ id: 'a', label: '  $\\log n$  ' }, 0, englishTranslate)).toBe(
      '$\\log n$',
    );
    expect(readableOptionLabel({ id: 'a', label: '   ' }, 1, englishTranslate)).toBe('Option 2');
  });

  test('blank block labels get a kind fallback', () => {
    expect(learningWidgetLabel(' Order steps ', 'Ordering')).toBe('Order steps');
    expect(learningWidgetLabel('   ', 'Ordering')).toBe('Ordering');
  });
});
