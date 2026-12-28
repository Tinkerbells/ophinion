import { describe, expect, test } from 'vitest';
import type { LearningDocument } from '@ophinion/protocol/llm';

import {
  activeLearningInteraction,
  blockFallbackText,
  documentHasRevealBlock,
  documentIsStructured,
  editableLearningForStep,
  inertCodeFence,
  learningSelection,
  learningWidgetsForStep,
  selectSingleOption,
  toggleMultiSelection,
} from './learning-document-logic';
import type { LearningInteraction, StudyStep } from './types';

const step: StudyStep = {
  id: 'step-1',
  sessionId: 'session-1',
  conceptId: 'concept-1',
  conceptVersion: 'v1',
  title: 'Complexity',
  topic: 'Algorithms',
  prompt: 'Which term grows more slowly?',
  mode: 'recall',
  reason: 'new',
  phase: 'awaiting_answer',
  revision: 2,
  revealed: false,
};

const document: LearningDocument = {
  version: 1,
  occurrenceId: 'occ-1',
  blocks: [
    { id: 'b-markdown', kind: 'markdown', text: 'Which term grows more slowly?' },
    {
      id: 'b-choice',
      kind: 'choice',
      label: 'Pick one',
      options: [
        { id: 'opt-linear', label: 'linear' },
        { id: 'opt-log', label: 'log' },
      ],
    },
    { id: 'b-reveal', kind: 'reveal' },
    { id: 'b-submit', kind: 'submit' },
  ],
};

const learning: LearningInteraction = {
  stepId: 'step-1',
  revision: 2,
  selection: ['opt-log'],
  onSelect: () => undefined,
  onHint: () => undefined,
  widgets: [],
  disabled: false,
};

describe('learning document selection rules', () => {
  test('only a matching step id and revision owns live interaction state', () => {
    expect(activeLearningInteraction(step, learning)).toBe(learning);
    expect(activeLearningInteraction({ ...step, revision: 3 }, learning)).toBeUndefined();
    expect(activeLearningInteraction({ ...step, id: 'step-2' }, learning)).toBeUndefined();
    expect(activeLearningInteraction(step, undefined)).toBeUndefined();
  });

  test('only an interactive awaiting_answer step without a submitted answer is editable', () => {
    expect(editableLearningForStep(step, true, learning)).toBe(learning);
    expect(editableLearningForStep(step, false, learning)).toBeUndefined();
    expect(
      editableLearningForStep({ ...step, phase: 'discussing' }, true, learning),
    ).toBeUndefined();
    expect(
      editableLearningForStep({ ...step, phase: 'discussing', answer: 'saved' }, true, learning),
    ).toBeUndefined();
  });

  test('availability is read only from the matching step binding', () => {
    const granted = { ...learning, widgets: ['ai-tutor/Ordering@1'] };
    expect(learningWidgetsForStep(step, granted)).toEqual(['ai-tutor/Ordering@1']);
    expect(learningWidgetsForStep({ ...step, id: 'step-other' }, granted)).toEqual([]);
    expect(learningWidgetsForStep({ ...step, revision: 1 }, granted)).toEqual([]);
    expect(learningWidgetsForStep(step, undefined)).toEqual([]);
  });

  test('submitted or historical steps fall back to saved selection', () => {
    expect(learningSelection(step, learning)).toEqual(['opt-log']);
    expect(learningSelection({ ...step, selection: ['opt-linear'] }, undefined)).toEqual([
      'opt-linear',
    ]);
    expect(
      learningSelection({ ...step, revision: 3, selection: ['opt-linear'] }, learning),
    ).toEqual(['opt-linear']);
    expect(learningSelection(step, undefined)).toEqual([]);
  });

  test('single choice replaces and multi-choice toggles without reordering others', () => {
    expect(selectSingleOption('opt-log')).toEqual(['opt-log']);
    expect(toggleMultiSelection(['a', 'b'], 'c')).toEqual(['a', 'b', 'c']);
    expect(toggleMultiSelection(['a', 'b', 'c'], 'b')).toEqual(['a', 'c']);
  });

  test('detects structured responses and reveal blocks', () => {
    expect(documentIsStructured(document)).toBe(true);
    expect(
      documentIsStructured({ ...document, blocks: [{ id: 'm', kind: 'markdown', text: 'Hi' }] }),
    ).toBe(false);
    expect(documentHasRevealBlock(document)).toBe(true);
    expect(
      documentHasRevealBlock({ ...document, blocks: [{ id: 'm', kind: 'markdown', text: 'Hi' }] }),
    ).toBe(false);
    expect(documentHasRevealBlock(undefined)).toBe(false);
  });

  test('block fallback keeps readable labels without opaque ids or widget metadata', () => {
    const specialist = {
      id: 'hidden-block-id',
      kind: 'matching' as const,
      label: 'Match operations',
      options: [{ id: 'hidden-left', label: 'push' }],
      targets: [{ id: 'hidden-target', label: 'LIFO' }],
      widget: { owner: 'hidden-owner', name: 'HiddenWidget', version: 1 as const },
    };
    const text = blockFallbackText(
      { ...document, occurrenceId: 'hidden-occ', blocks: [specialist] },
      specialist,
    );
    expect(text).toContain('Match operations');
    expect(text).toContain('Left 1. push');
    expect(text).toContain('Target 1. LIFO');
    for (const hidden of [
      'hidden-occ',
      'hidden-block-id',
      'hidden-left',
      'hidden-target',
      'hidden-owner',
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  test('code fallback fence outgrows embedded backtick runs', () => {
    expect(inertCodeFence('const x = 1;')).toBe('```\nconst x = 1;\n```');
    expect(inertCodeFence('a ``` b')).toBe('````\na ``` b\n````');
  });
});
