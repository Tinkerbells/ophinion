// New file (not derived from Paseo): selection rules and registry availability for the
// ordering, matching and code trace learning widgets.

import {
  isApprovedLearningWidgetEvent,
  learningWidgetReference,
  type LearningWidgetBlockView,
  type LearningWidgetContribution,
} from '@ophinion/plugin-sdk/client';

import type { Translate } from '../../../messages';
import { learningWidgetRegistry } from './learning-widget-registry';

export type SupportedLearningWidgetKind = 'ordering' | 'matching' | 'codeTrace';

export interface LearningWidgetOptionView {
  readonly id: string;
  readonly label: string;
}

export interface LearningWidgetRefView {
  readonly owner: string;
  readonly name: string;
  readonly version: number;
}

/**
 * Registry-driven availability for a block widget. True only when the conversation advertises
 * the reference, a matching component is registered and its contract kind matches the block.
 */
export function learningWidgetAvailable(
  kind: SupportedLearningWidgetKind,
  widget: LearningWidgetRefView | undefined,
  widgets: readonly string[],
): boolean {
  if (widget === undefined) return false;
  const reference = learningWidgetReference(widget);
  if (!widgets.includes(reference)) return false;
  const resolution = learningWidgetRegistry.resolve(reference);
  return resolution.available && resolution.entry.contribution.kind === kind;
}

export function validateOrderingSelection(
  options: readonly LearningWidgetOptionView[],
  selection: unknown,
): readonly string[] | null {
  if (!Array.isArray(selection)) return null;
  if (options.length === 0 || selection.length !== options.length) return null;
  const optionIds = new Set(options.map((option) => option.id));
  const seen = new Set<string>();
  for (let index = 0; index < selection.length; index += 1) {
    const optionId: unknown = selection[index];
    if (typeof optionId !== 'string' || !optionIds.has(optionId) || seen.has(optionId)) {
      return null;
    }
    seen.add(optionId);
  }
  return selection.slice() as string[];
}

export function validateMatchingSelection(
  options: readonly LearningWidgetOptionView[],
  targets: readonly LearningWidgetOptionView[],
  selection: unknown,
): readonly string[] | null {
  if (!Array.isArray(selection)) return null;
  if (options.length === 0 || selection.length !== options.length) return null;
  const targetIds = new Set(targets.map((target) => target.id));
  const used = new Set<string>();
  for (let index = 0; index < selection.length; index += 1) {
    const targetId: unknown = selection[index];
    if (typeof targetId !== 'string') return null;
    if (targetId === '') continue;
    if (!targetIds.has(targetId) || used.has(targetId)) return null;
    used.add(targetId);
  }
  return selection.slice() as string[];
}

export function validateLearningWidgetSelection(
  block: LearningWidgetBlockView,
  selection: unknown,
): readonly string[] | null {
  if (block.kind === 'ordering') return validateOrderingSelection(block.options, selection);
  if (block.kind === 'matching') {
    return validateMatchingSelection(block.options, block.targets, selection);
  }
  return null;
}

export interface LearningWidgetEmitGuard {
  readonly disabled: boolean;
  readonly activeEntry: boolean;
  readonly descriptor: LearningWidgetContribution;
}

/**
 * Host-side gate for component selection events: refuses disabled and deactivated/replaced
 * widgets, validates the event shape and block IDs before copying, and requires an approved
 * event type for the active descriptor.
 */
export function validateLearningWidgetEmit(
  block: LearningWidgetBlockView,
  event: unknown,
  guard: LearningWidgetEmitGuard,
): readonly string[] | null {
  if (guard.disabled || !guard.activeEntry) return null;
  if (typeof event !== 'object' || event === null) return null;
  const candidate = event as { readonly type?: unknown; readonly selection?: unknown };
  if (candidate.type !== 'selection.change') return null;
  const selection = validateLearningWidgetSelection(block, candidate.selection);
  if (selection === null) return null;
  const approved = isApprovedLearningWidgetEvent(guard.descriptor, {
    type: 'selection.change',
    selection,
  });
  return approved ? selection : null;
}

export interface OrderingState {
  /** Every option ID once: chosen IDs first, then remaining options in declared order. */
  readonly order: readonly string[];
  /** True only when the selection is a complete permutation of the declared options. */
  readonly deliberate: boolean;
}

export function orderingState(
  options: readonly LearningWidgetOptionView[],
  selection: readonly string[],
): OrderingState {
  const optionIds = options.map((option) => option.id);
  const allowed = new Set(optionIds);
  const seen = new Set<string>();
  const chosen: string[] = [];
  for (const id of selection) {
    if (allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      chosen.push(id);
    }
  }
  const missing = optionIds.filter((id) => !seen.has(id));
  return {
    order: [...chosen, ...missing],
    deliberate:
      optionIds.length > 0 && missing.length === 0 && selection.length === optionIds.length,
  };
}

export function keepOrderingSelection(options: readonly LearningWidgetOptionView[]): string[] {
  return options.map((option) => option.id);
}

export type OrderingMoveDirection = 'up' | 'down';

export function moveOrderingOption(
  order: readonly string[],
  id: string,
  direction: OrderingMoveDirection,
): string[] | null {
  const index = order.indexOf(id);
  if (index < 0) return null;
  const nextIndex = direction === 'up' ? index - 1 : index + 1;
  if (nextIndex < 0 || nextIndex >= order.length) return null;
  const next = [...order];
  const moved = next.splice(index, 1)[0];
  if (moved === undefined) return null;
  next.splice(nextIndex, 0, moved);
  return next;
}

export interface MatchingState {
  /** One target ID per left option in order; '' marks an unmatched left. */
  readonly matches: readonly string[];
  readonly complete: boolean;
}

export function matchingState(
  options: readonly LearningWidgetOptionView[],
  targets: readonly LearningWidgetOptionView[],
  selection: readonly string[],
): MatchingState {
  const targetIds = new Set(targets.map((target) => target.id));
  const used = new Set<string>();
  const matches = options.map((_, index) => {
    const value = selection[index];
    if (typeof value !== 'string' || value.length === 0) return '';
    if (!targetIds.has(value) || used.has(value)) return '';
    used.add(value);
    return value;
  });
  return {
    matches,
    complete: options.length > 0 && selection.length === options.length && matches.every(Boolean),
  };
}

/**
 * Assign or clear one left option's target. Matching is one-to-one: choosing a target already
 * used by another left clears that other left. Returns a full left-aligned selection with ''
 * for any unmatched left; the host must require a complete selection before submission.
 */
export function setMatchingTarget(
  options: readonly LearningWidgetOptionView[],
  targets: readonly LearningWidgetOptionView[],
  selection: readonly string[],
  leftIndex: number,
  targetId: string,
): string[] | null {
  if (!Number.isInteger(leftIndex) || leftIndex < 0 || leftIndex >= options.length) return null;
  if (targetId !== '' && !targets.some((target) => target.id === targetId)) return null;
  const next = [...matchingState(options, targets, selection).matches];
  if (targetId === '') {
    next[leftIndex] = '';
    return next;
  }
  for (let index = 0; index < next.length; index += 1) {
    if (next[index] === targetId) next[index] = '';
  }
  next[leftIndex] = targetId;
  return next;
}

export function readableOptionLabel(
  option: LearningWidgetOptionView,
  index: number,
  t: Translate,
): string {
  const label = option.label.trim();
  return label.length > 0 ? label : t('optionFallback', { index: index + 1 });
}

export function learningWidgetLabel(label: string, fallback: string): string {
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}
