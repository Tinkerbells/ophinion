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

import { useMessages, type MessageId, type Translate } from '../../../messages';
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

const ORDERING_FALLBACK_LABEL: MessageId = 'widgetOrdering';
const MATCHING_FALLBACK_LABEL: MessageId = 'widgetMatching';
const CODE_TRACE_FALLBACK_LABEL: MessageId = 'widgetCodeTrace';
const MATCHING_UNMATCHED_LABEL: MessageId = 'widgetNotMatched';
const KEEP_ORDER_LABEL: MessageId = 'widgetKeepOrder';
const ORDERING_HINT: MessageId = 'widgetOrderingHint';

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
  const t = useMessages();
  const options = new Map(
    block.options.map((option, index) => [
      option.id,
      { text: option.label, label: readableOptionLabel(option, index, t) },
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
                  label={t('moveUp', { label: option.label })}
                  size="sm"
                  disabled={index === 0}
                  icon={<ArrowUp size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
                  onPress={() => onMove(id, 'up')}
                />
                <IconButton
                  label={t('moveDown', { label: option.label })}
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
  const t = useMessages();
  const state = orderingState(block.options, selection);
  const fallback = t(ORDERING_FALLBACK_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);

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
      <WidgetHeading label={block.label} fallback={fallback} />
      <OrderingRows
        block={block}
        orderedIds={state.order}
        disabled={disabled}
        onMove={handleMove}
      />
      {disabled || state.deliberate ? null : (
        <Stack gap={2}>
          <Text variant="caption" muted>
            {t(ORDERING_HINT)}
          </Text>
          <Inline gap={2}>
            <Button variant="outline" size="sm" onPress={handleKeepOrder}>
              {t(KEEP_ORDER_LABEL)}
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
  t: Translate,
): readonly { readonly label: string; readonly value: string }[] {
  return [
    { label: t(MATCHING_UNMATCHED_LABEL), value: '' },
    ...targets.map((target, index) => ({
      label: readableOptionLabel(target, index, t),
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
  const t = useMessages();
  const unmatched = t(MATCHING_UNMATCHED_LABEL);
  const targetLabels = new Map(
    block.targets.map((target, index) => [target.id, readableOptionLabel(target, index, t)]),
  );
  return (
    <Stack gap={1}>
      {block.options.map((option, index) => {
        const targetId = matches[index] ?? '';
        const targetLabel = targetId === '' ? unmatched : (targetLabels.get(targetId) ?? unmatched);
        return (
          <Text key={option.id} variant="body">
            {`${readableOptionLabel(option, index, t)} — ${targetLabel}`}
          </Text>
        );
      })}
    </Stack>
  );
}

function MatchingWidget({ block, selection, onSelect, disabled }: MatchingWidgetProps) {
  const t = useMessages();
  const state = matchingState(block.options, block.targets, selection);
  const fallback = t(MATCHING_FALLBACK_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);
  const selectOptions = matchingSelectOptions(block.targets, t);

  if (disabled) {
    return (
      <View
        role="group"
        accessibilityLabel={groupLabel}
        testID={`learning-widget-${block.id}`}
        className="w-full min-w-0 gap-2"
      >
        <WidgetHeading label={block.label} fallback={fallback} />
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
      <WidgetHeading label={block.label} fallback={fallback} />
      <Stack gap={2}>
        {block.options.map((option, index) => (
          <SelectField
            key={option.id}
            label={readableOptionLabel(option, index, t)}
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
  const t = useMessages();
  return (
    <View
      role="group"
      accessibilityLabel={accessibilityLabel}
      testID={`learning-widget-${blockId}`}
      className="w-full min-w-0 gap-2 rounded-md border border-border bg-surface1 p-3"
    >
      <WidgetHeading label={label} fallback={fallbackTitle} />
      <Inline gap={2}>
        <StatusBadge label={t('widgetUnavailable')} tone="warning" />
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
  const t = useMessages();
  const state = orderingState(block.options, selection);
  const orderedIds = state.deliberate ? state.order : keepOrderingSelection(block.options);
  const fallback = t(ORDERING_FALLBACK_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);
  const options = new Map(
    block.options.map((option, index) => [option.id, readableOptionLabel(option, index, t)]),
  );
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={fallback}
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
  const t = useMessages();
  const state = matchingState(block.options, block.targets, selection);
  const fallback = t(MATCHING_FALLBACK_LABEL);
  const unmatched = t(MATCHING_UNMATCHED_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);
  const targetLabels = new Map(
    block.targets.map((target, index) => [target.id, readableOptionLabel(target, index, t)]),
  );
  const hasMatches = state.matches.some((targetId) => targetId !== '');
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={fallback}
    >
      <Stack gap={2}>
        {hasMatches ? (
          <Stack gap={1}>
            <Text variant="label" muted>
              {t('yourMatches')}
            </Text>
            {block.options.map((option, index) => {
              const targetId = state.matches[index] ?? '';
              const targetLabel =
                targetId === '' ? unmatched : (targetLabels.get(targetId) ?? unmatched);
              return (
                <Text key={option.id} variant="body">
                  {`${readableOptionLabel(option, index, t)} — ${targetLabel}`}
                </Text>
              );
            })}
          </Stack>
        ) : null}
        <Stack gap={1}>
          <Text variant="label" muted>
            {t('itemsLabel')}
          </Text>
          {block.options.map((option, index) => (
            <Text key={option.id} variant="body">
              {`${index + 1}. ${readableOptionLabel(option, index, t)}`}
            </Text>
          ))}
        </Stack>
        <Stack gap={1}>
          <Text variant="label" muted>
            {t('targetsLabel')}
          </Text>
          {block.targets.map((target, index) => (
            <Text key={target.id} variant="body">
              {`${index + 1}. ${readableOptionLabel(target, index, t)}`}
            </Text>
          ))}
        </Stack>
      </Stack>
    </WidgetFallbackFrame>
  );
}

function CodeTraceContent({ block }: { readonly block: CodeTraceBlockView }) {
  const t = useMessages();
  const fallback = t(CODE_TRACE_FALLBACK_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);
  return (
    <View
      role="group"
      accessibilityLabel={groupLabel}
      testID={`learning-widget-${block.id}`}
      className="w-full min-w-0 gap-2"
    >
      <WidgetHeading label={block.label} fallback={fallback} />
      <HighlightedCodeBlock code={block.text} language={null} />
    </View>
  );
}

function CodeTraceFallback({ block }: { readonly block: CodeTraceBlockView }) {
  const t = useMessages();
  const fallback = t(CODE_TRACE_FALLBACK_LABEL);
  const groupLabel = learningWidgetLabel(block.label, fallback);
  return (
    <WidgetFallbackFrame
      blockId={block.id}
      accessibilityLabel={groupLabel}
      label={block.label}
      fallbackTitle={fallback}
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
