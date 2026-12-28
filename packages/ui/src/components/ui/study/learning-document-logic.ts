// New file (not derived from Paseo): pure selection and fallback rules for learning documents.

import {
  learningDocumentText,
  type LearningBlock,
  type LearningDocument,
} from '@ophinion/protocol/llm';

import type { LearningInteraction, StudyStep } from './types';

export type SelectionDocumentBlock = Extract<
  LearningBlock,
  { readonly kind: 'choice' | 'multiChoice' | 'ordering' | 'matching' }
>;

export type SpecialistDocumentBlock = Extract<
  LearningBlock,
  { readonly kind: 'ordering' | 'matching' | 'codeTrace' }
>;

export function isSelectionBlock(block: LearningBlock): block is SelectionDocumentBlock {
  return (
    block.kind === 'choice' ||
    block.kind === 'multiChoice' ||
    block.kind === 'ordering' ||
    block.kind === 'matching'
  );
}

export function isSpecialistBlock(block: LearningBlock): block is SpecialistDocumentBlock {
  return block.kind === 'ordering' || block.kind === 'matching' || block.kind === 'codeTrace';
}

export function documentIsStructured(document: LearningDocument | undefined): boolean {
  if (document === undefined) return false;
  return document.blocks.some(isSelectionBlock);
}

export function documentHasRevealBlock(document: LearningDocument | undefined): boolean {
  if (document === undefined) return false;
  return document.blocks.some((block) => block.kind === 'reveal');
}

export function activeLearningInteraction(
  step: StudyStep,
  learning: LearningInteraction | undefined,
): LearningInteraction | undefined {
  if (learning === undefined) return undefined;
  if (learning.stepId !== step.id || learning.revision !== step.revision) return undefined;
  return learning;
}

export function editableLearningForStep(
  step: StudyStep,
  interactive: boolean,
  learning: LearningInteraction | undefined,
): LearningInteraction | undefined {
  if (!interactive) return undefined;
  if (step.phase !== 'awaiting_answer' || step.answer !== undefined) return undefined;
  return learning;
}

export function learningWidgetsForStep(
  step: StudyStep,
  learning: LearningInteraction | undefined,
): readonly string[] {
  const active = activeLearningInteraction(step, learning);
  return active?.widgets ?? [];
}

export function learningSelection(
  step: StudyStep,
  learning: LearningInteraction | undefined,
): readonly string[] {
  const active = activeLearningInteraction(step, learning);
  if (active !== undefined) return active.selection;
  return step.selection ?? [];
}

export function selectSingleOption(optionId: string): readonly string[] {
  return [optionId];
}

export function toggleMultiSelection(
  selection: readonly string[],
  optionId: string,
): readonly string[] {
  if (selection.includes(optionId)) {
    return selection.filter((id) => id !== optionId);
  }
  return [...selection, optionId];
}

/** Readable inert fallback for one block; never includes opaque IDs or widget references. */
export function blockFallbackText(document: LearningDocument, block: LearningBlock): string {
  return learningDocumentText({
    version: document.version,
    occurrenceId: document.occurrenceId,
    blocks: [block],
  });
}

/** Wraps literal code in a fence longer than any backtick run already present. */
export function inertCodeFence(text: string): string {
  let longest = 0;
  let current = 0;
  for (const character of text) {
    if (character === '`') {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}
