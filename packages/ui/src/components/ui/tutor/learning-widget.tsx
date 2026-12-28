// New file (not derived from Paseo): native, non-drag ordering and matching widgets plus the inert
// code trace presentation for the bounded learning widget catalog.

import type { LearningBlock } from '@ophinion/protocol/llm';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  isApprovedLearningWidgetEvent,
  learningWidgetReference,
  type LearningWidgetBlockView,
  type LearningWidgetContribution,
  type LearningWidgetKind,
  type LearningWidgetRendererProps,
} from '@ophinion/plugin-sdk/client';
import ArrowDown from 'lucide-react-native/icons/arrow-down';
import ArrowUp from 'lucide-react-native/icons/arrow-up';
import { useRef, useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';

import { metrics } from '../../../tokens';
import { useTheme } from '../../../theme';
import { Button, IconButton } from '../controls/button';
import { SelectField } from '../controls/select';
import { StatusBadge } from '../feedback';
import { Inline, Stack, Text } from '../layout';
import { MarkdownRenderer } from '../markdown';
import { HighlightedCodeBlock } from '../markdown/highlighted-code-block';
import {
  keepOrderingSelection,
  learningWidgetLabel,
  matchingState,
  moveOrderingOption,
  orderingState,
  readableOptionLabel,
  setMatchingTarget,
  validateLearningWidgetEmit,
  type OrderingMoveDirection,
} from './learning-widget-model';
import {
  learningWidgetRegistry,
  learningWidgetRegistryRevision,
  selectionChangeEvent,
  subscribeLearningWidgetRegistry,
  supportedLearningWidgets,
  type LearningWidgetComponent,
  type LearningWidgetComponentRegistry,
} from './learning-widget-registry';

export { learningWidgetRegistry, supportedLearningWidgets };
export type { LearningWidgetComponent, LearningWidgetComponentRegistry };

const ORDERING_FALLBACK_LABEL = 'Ordering';
const MATCHING_FALLBACK_LABEL = 'Matching';
const CODE_TRACE_FALLBACK_LABEL = 'Code trace';
const WIDGET_UNAVAILABLE_LABEL = 'Widget unavailable';
const MATCHING_UNMATCHED_LABEL = 'Not matched';
const KEEP_ORDER_LABEL = 'Keep this order';
const ORDERING_HINT = 'Move items with the buttons, or keep this order as your answer.';

type SpecialistLearningBlock = Extract<
  LearningBlock,
  { kind: 'ordering' | 'matching' | 'codeTrace' }
>;
type OrderingBlockView = Extract<LearningWidgetBlockView, { readonly kind: 'ordering' }>;
type MatchingBlockView = Extract<LearningWidgetBlockView, { readonly kind: 'matching' }>;
type CodeTraceBlockView = Extract<LearningWidgetBlockView, { readonly kind: 'codeTrace' }>;

export interface LearningWidgetProps {
  readonly block: LearningBlock;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly disabled: boolean;
  readonly widgets: readonly string[];
}

function isSpecialistLearningBlock(block: LearningBlock): block is SpecialistLearningBlock {
  return block.kind === 'ordering' || block.kind === 'matching' || block.kind === 'codeTrace';
}

function WidgetHeading({ label, fallback }: { readonly label: string; readonly fallback: string }) {
  return (
    <MarkdownRenderer text={learningWidgetLabel(label, fallback)} destinations="https" compact />
  );
}

interface OrderingRowsProps {
  readonly block: OrderingBlockView;
  readonly orderedIds: readonly string[];
  readonly disabled: boolean;
  readonly onMove: (id: string, direction: OrderingMoveDirection) => void;
}

function OrderingRows({ block, orderedIds, disabled, onMove }: OrderingRowsProps) {
  const colors = useTheme();
  const options = new Map(
    block.options.map((option, index) => [
      option.id,
      { text: option.label, label: readableOptionLabel(option, index) },
    ]),
  );
  return (
    <Stack gap={2}>
      {orderedIds.map((id, index) => {
        const option = options.get(id);
        if (option === undefined) return null;
        return (
          <View
            key={id}
            testID={`learning-widget-${block.id}-order-${id}`}
            className="w-full min-w-0 flex-row items-start gap-3 rounded-md border border-border bg-surface1 p-3"
          >
            <Text variant="caption" muted>{`${index + 1}.`}</Text>
            <View className="min-w-0 flex-1">
              <MarkdownRenderer
                text={learningWidgetLabel(option.text, option.label)}
                destinations="https"
                compact
              />
            </View>
            {disabled ? null : (
              <Inline gap={1}>
                <IconButton
                  label={`Move ${option.label} up`}
                  size="sm"
                  disabled={index === 0}
                  icon={<ArrowUp size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
                  onPress={() => onMove(id, 'up')}
                />
                <IconButton
                  label={`Move ${option.label} down`}
                  size="sm"
                  disabled={index === orderedIds.length - 1}
                  icon={<ArrowDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
                  onPress={() => onMove(id, 'down')}
                />
              </Inline>
            )}
          </View>
        );
      })}
    </Stack>
  );
}

interface OrderingWidgetProps {
  readonly block: OrderingBlockView;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly disabled: boolean;
}

function OrderingWidget({ block, selection, onSelect, disabled }: OrderingWidgetProps) {
  const state = orderingState(block.options, selection);
  const groupLabel = learningWidgetLabel(block.label, ORDERING_FALLBACK_LABEL);

  function handleMove(id: string, direction: OrderingMoveDirection) {
    if (disabled) return;
    const next = moveOrderingOption(state.order, id, direction);
    if (next !== null) onSelect(next);
  }

  function handleKeepOrder() {
    if (disabled) return;
    onSelect(keepOrderingSelection(block.options));
  }

  return (
    <View
      role="group"
      accessibilityLabel={groupLabel}
      testID={`learning-widget-${block.id}`}
      className="w-full min-w-0 gap-2"
    >
      <WidgetHeading label={block.label} fallback={ORDERING_FALLBACK_LABEL} />
      <OrderingRows
        block={block}
        orderedIds={state.order}
        disabled={disabled}
        onMove={handleMove}
      />
      {disabled || state.deliberate ? null : (
        <Stack gap={2}>
          <Text variant="caption" muted>
            {ORDERING_HINT}
          </Text>
          <Inline gap={2}>
            <Button variant="outline" size="sm" onPress={handleKeepOrder}>
              {KEEP_ORDER_LABEL}
            </Button>
          </Inline>
        </Stack>
      )}
    </View>
  );
}

interface MatchingWidgetProps {
  readonly block: MatchingBlockView;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly disabled: boolean;
}

function matchingSelectOptions(
  targets: MatchingBlockView['targets'],
): readonly { readonly label: string; readonly value: string }[] {
  return [
    { label: MATCHING_UNMATCHED_LABEL, value: '' },
    ...targets.map((target, index) => ({
      label: readableOptionLabel(target, index),
      value: target.id,
    })),
  ];
}

function MatchingReadOnly({
  block,
  matches,
}: {
  readonly block: MatchingBlockView;
  readonly matches: readonly string[];
}) {
  const targetLabels = new Map(
    block.targets.map((target, index) => [target.id, readableOptionLabel(target, index)]),
  );
  return (
    <Stack gap={1}>
      {block.options.map((option, index) => {
        const targetId = matches[index] ?? '';
        const targetLabel =
          targetId === ''
            ? MATCHING_UNMATCHED_LABEL
            : (targetLabels.get(targetId) ?? MATCHING_UNMATCHED_LABEL);
        return (
          <Text key={option.id} variant="body">
            {`${readableOptionLabel(option, index)} — ${targetLabel}`}
          </Text>
        );
      })}
    </Stack>
  );
}

function MatchingWidget({ block, selection, onSelect, disabled }: MatchingWidgetProps) {
  const state = matchingState(block.options, block.targets, selection);
  const groupLabel = learningWidgetLabel(block.label, MATCHING_FALLBACK_LABEL);
  const selectOptions = matchingSelectOptions(block.targets);

  if (disabled) {
    return (
      <View
        role="group"
        accessibilityLabel={groupLabel}
        testID={`learning-widget-${block.id}`}
        className="w-full min-w-0 gap-2"
      >
        <WidgetHeading label={block.label} fallback={MATCHING_FALLBACK_LABEL} />
        <MatchingReadOnly block={block} matches={state.matches} />
      </View>
    );
  }

  return (
    <View
      role="group"
      accessibilityLabel={groupLabel}
      testID={`learning-widget-${block.id}`}
      className="w-full min-w-0 gap-2"
    >
      <WidgetHeading label={block.label} fallback={MATCHING_FALLBACK_LABEL} />
      <Stack gap={2}>
        {block.options.map((option, index) => (
          <SelectField
            key={option.id}
            label={readableOptionLabel(option, index)}
            value={state.matches[index] ?? ''}
            options={selectOptions}
            onChange={(nextTarget) => {
              const next = setMatchingTarget(
                block.options,
                block.targets,
                selection,
                index,
                nextTarget,
              );
              if (next !== null) onSelect(next);
            }}
            testID={`learning-widget-${block.id}-match-${option.id}`}
          />
        ))}
      </Stack>
    </View>
  );
}

function WidgetFallbackFrame({
  blockId,
  accessibilityLabel,
  label,
  fallbackTitle,
  children,
}: {
  readonly blockId: string;
  readonly accessibilityLabel: string;
  readonly label: string;
  readonly fallbackTitle: string;
  readonly children: ReactNode;
}) {
  return (
    <View
      role="group"
      accessibilityLabel={accessibilityLabel}
      testID={`learning-widget-${blockId}`}
      className="w-full min-w-0 gap-2 rounded-md border border-border bg-surface1 p-3"
    >
      <WidgetHeading label={label} fallback={fallbackTitle} />
      <Inline gap={2}>
        <StatusBadge label={WIDGET_UNAVAILABLE_LABEL} tone="warning" />
      </Inline>
      {children}
    </View>
  );
}

function OrderingFallback({
  block,
  selection,
}: {
  readonly block: OrderingBlockView;
  readonly selection: readonly string[];
}) {
  const state = orderingState(block.options, selection);
  const orderedIds = state.deliberate ? state.order : keepOrderingSelection(block.options);
  const groupLabel = learningWidgetLabel(block.label, ORDERING_FALLBACK_LABEL);
  const options = new Map(
    block.options.map((option, index) => [option.id, readableOptionLabel(option, index)]),
  );
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={ORDERING_FALLBACK_LABEL}
    >
      <Stack gap={2}>
        {orderedIds.map((id, index) => {
          const optionLabel = options.get(id);
          if (optionLabel === undefined) return null;
          return (
            <View
              key={id}
              testID={`learning-widget-${block.id}-fallback-order-${id}`}
              className="flex-row items-start gap-2"
            >
              <Text variant="caption" muted>{`${index + 1}.`}</Text>
              <View className="min-w-0 flex-1">
                <MarkdownRenderer text={optionLabel} destinations="https" compact />
              </View>
            </View>
          );
        })}
      </Stack>
    </WidgetFallbackFrame>
  );
}

function MatchingFallback({
  block,
  selection,
}: {
  readonly block: MatchingBlockView;
  readonly selection: readonly string[];
}) {
  const state = matchingState(block.options, block.targets, selection);
  const groupLabel = learningWidgetLabel(block.label, MATCHING_FALLBACK_LABEL);
  const targetLabels = new Map(
    block.targets.map((target, index) => [target.id, readableOptionLabel(target, index)]),
  );
  const hasMatches = state.matches.some((targetId) => targetId !== '');
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={MATCHING_FALLBACK_LABEL}
    >
      <Stack gap={2}>
        {hasMatches ? (
          <Stack gap={1}>
            <Text variant="label" muted>
              Your matches
            </Text>
            {block.options.map((option, index) => {
              const targetId = state.matches[index] ?? '';
              const targetLabel =
                targetId === ''
                  ? MATCHING_UNMATCHED_LABEL
                  : (targetLabels.get(targetId) ?? MATCHING_UNMATCHED_LABEL);
              return (
                <Text key={option.id} variant="body">
                  {`${readableOptionLabel(option, index)} — ${targetLabel}`}
                </Text>
              );
            })}
          </Stack>
        ) : null}
        <Stack gap={1}>
          <Text variant="label" muted>
            Items
          </Text>
          {block.options.map((option, index) => (
            <Text key={option.id} variant="body">
              {`${index + 1}. ${readableOptionLabel(option, index)}`}
            </Text>
          ))}
        </Stack>
        <Stack gap={1}>
          <Text variant="label" muted>
            Targets
          </Text>
          {block.targets.map((target, index) => (
            <Text key={target.id} variant="body">
              {`${index + 1}. ${readableOptionLabel(target, index)}`}
            </Text>
          ))}
        </Stack>
      </Stack>
    </WidgetFallbackFrame>
  );
}

function CodeTraceContent({ block }: { readonly block: CodeTraceBlockView }) {
  const groupLabel = learningWidgetLabel(block.label, CODE_TRACE_FALLBACK_LABEL);
  return (
    <View
      role="group"
      accessibilityLabel={groupLabel}
      testID={`learning-widget-${block.id}`}
      className="w-full min-w-0 gap-2"
    >
      <WidgetHeading label={block.label} fallback={CODE_TRACE_FALLBACK_LABEL} />
      <HighlightedCodeBlock code={block.text} language={null} />
    </View>
  );
}

function CodeTraceFallback({ block }: { readonly block: CodeTraceBlockView }) {
  const groupLabel = learningWidgetLabel(block.label, CODE_TRACE_FALLBACK_LABEL);
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={CODE_TRACE_FALLBACK_LABEL}
    >
      <HighlightedCodeBlock code={block.text} language={null} />
    </WidgetFallbackFrame>
  );
}

function LearningWidgetFallback({
  block,
  selection,
}: {
  readonly block: LearningWidgetBlockView;
  readonly selection: readonly string[];
}) {
  if (block.kind === 'ordering') {
    return <OrderingFallback block={block} selection={selection} />;
  }
  if (block.kind === 'matching') {
    return <MatchingFallback block={block} selection={selection} />;
  }
  return <CodeTraceFallback block={block} />;
}

function emitSelection(
  descriptor: LearningWidgetContribution,
  emit: LearningWidgetRendererProps['emit'],
  selection: readonly string[],
): void {
  const event = selectionChangeEvent(selection);
  if (isApprovedLearningWidgetEvent(descriptor, event)) emit(event);
}

export function OrderingLearningWidget({
  block,
  descriptor,
  selection,
  disabled,
  editable,
  emit,
}: LearningWidgetRendererProps) {
  if (block.kind !== 'ordering') return null;
  return (
    <OrderingWidget
      block={block}
      selection={selection}
      onSelect={(ids) => emitSelection(descriptor, emit, ids)}
      disabled={disabled || !editable}
    />
  );
}

export function MatchingLearningWidget({
  block,
  descriptor,
  selection,
  disabled,
  editable,
  emit,
}: LearningWidgetRendererProps) {
  if (block.kind !== 'matching') return null;
  return (
    <MatchingWidget
      block={block}
      selection={selection}
      onSelect={(ids) => emitSelection(descriptor, emit, ids)}
      disabled={disabled || !editable}
    />
  );
}

export function CodeTraceLearningWidget({ block }: LearningWidgetRendererProps) {
  if (block.kind !== 'codeTrace') return null;
  return <CodeTraceContent block={block} />;
}

export const firstPartyLearningWidgetComponents: Readonly<
  Record<LearningWidgetKind, LearningWidgetComponent>
> = {
  ordering: OrderingLearningWidget,
  matching: MatchingLearningWidget,
  codeTrace: CodeTraceLearningWidget,
};

function ResolvedLearningWidget({
  block,
  selection,
  onSelect,
  disabled,
  widgets,
}: {
  readonly block: LearningWidgetBlockView;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly disabled: boolean;
  readonly widgets: readonly string[];
}) {
  useSyncExternalStore(subscribeLearningWidgetRegistry, learningWidgetRegistryRevision);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const reference = learningWidgetReference(block.widget);
  const resolution = widgets.includes(reference)
    ? learningWidgetRegistry.resolve(reference)
    : undefined;
  if (
    resolution === undefined ||
    !resolution.available ||
    resolution.entry.contribution.kind !== block.kind
  ) {
    return <LearningWidgetFallback block={block} selection={selection} />;
  }
  const entry = resolution.entry;
  const WidgetComponent = entry.component;
  const descriptor = entry.contribution;
  return (
    <WidgetComponent
      block={block}
      descriptor={descriptor}
      selection={selection}
      editable={!disabled}
      disabled={disabled}
      emit={(event) => {
        const isDisabled = disabledRef.current;
        const current = isDisabled ? null : learningWidgetRegistry.resolve(reference);
        const activeEntry =
          current !== null &&
          current.available &&
          current.entry === entry &&
          current.entry.contribution.kind === block.kind;
        const validated = validateLearningWidgetEmit(block, event, {
          disabled: isDisabled,
          activeEntry,
          descriptor,
        });
        if (validated !== null) onSelect(validated);
      }}
    />
  );
}

/** Registers the first-party native widgets; returns cleanup for explicit registry teardown. */
export function registerFirstPartyLearningWidgets(
  registry: LearningWidgetComponentRegistry = learningWidgetRegistry,
): () => void {
  const disposals: Array<() => void> = [];
  try {
    for (const contribution of FIRST_PARTY_LEARNING_WIDGETS) {
      if (registry.get(learningWidgetReference(contribution)) !== undefined) continue;
      disposals.push(
        registry.register(contribution, firstPartyLearningWidgetComponents[contribution.kind]),
      );
    }
  } catch (error) {
    for (const dispose of disposals.reverse()) dispose();
    throw error;
  }
  return () => {
    for (const dispose of disposals.splice(0).reverse()) dispose();
  };
}

registerFirstPartyLearningWidgets();

export function LearningWidget(props: LearningWidgetProps) {
  if (!isSpecialistLearningBlock(props.block)) return null;
  return (
    <ResolvedLearningWidget
      block={props.block}
      selection={props.selection}
      onSelect={props.onSelect}
      disabled={props.disabled}
      widgets={props.widgets}
    />
  );
}
