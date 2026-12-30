/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/composer/agent-controls/model-sheet.tsx,
 * packages/app/src/composer/agent-controls/control-items.tsx,
 * packages/app/src/composer/agent-controls/composer-control.tsx,
 * packages/app/src/composer/agent-controls/layout.ts,
 * packages/app/src/composer/agent-controls/sheet-control-layout.ts,
 * packages/app/src/composer/agent-controls/sheet-home.tsx,
 * packages/app/src/components/ui/combobox-trigger.tsx,
 * packages/app/src/components/ui/stepped-slider.tsx,
 * packages/app/src/components/ui/stepped-slider-math.ts and
 * packages/app/src/agent-controls/labels.ts; context ring delegated to model-context.tsx.
 * Provider-grouped searchable model rows adapted from
 * packages/app/src/provider-selection/model-catalog.ts and provider-selection.ts.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as NativeText } from '../../../theme/fonts';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Pressable, View, type LayoutChangeEvent, type PressableProps } from 'react-native';
import Bot from 'lucide-react-native/icons/bot';
import Brain from 'lucide-react-native/icons/brain';
import Check from 'lucide-react-native/icons/check';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import Pi from 'lucide-react-native/icons/pi';
import Settings from 'lucide-react-native/icons/settings';
import Sparkles from 'lucide-react-native/icons/sparkles';

import { useLayout } from '../../../environment';
import { localizeMessage, useMessages, type Translate } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, typography } from '../../../tokens';
import { Button, IconButton, PressHighlight } from '../controls/button';
import { SegmentedControl } from '../controls/selection';
import { LoadingState, StatusBadge } from '../feedback';
import { Text } from '../layout';
import { AnchoredMenu, type AnchoredMenuOption } from './anchored-menu';
import { useComposerConfiguration } from './composer-config';
import { ModelContext } from './model-context';
import { groupModelOptions } from './model-picker';
import { formatReasoningLabel } from './reasoning-label';
import { safeModelReason } from './safe-reason';
import type { ModelOption, ModelSelection } from './types';

export interface ModelSelectorProps {
  /** A null catalog is loading, while an empty catalog has finished loading. */
  models: readonly ModelOption[] | null;
  selection: ModelSelection;
  onChange(next: ModelSelection): void;
  onConfigure?: () => void;
  busy?: boolean;
  disabled?: boolean;
  openSignal?: number;
  contextUsedTokens?: number;
  /** Called when the model picker opens so the app can request one stale catalog refresh. */
  onOpenPicker?: () => void;
}

interface ReasoningChoice {
  readonly value: string;
  readonly label: string;
}

type ReasoningSheetLayout = 'slider' | 'pills' | 'radioList';

type WebKeyEvent = { readonly key: string; preventDefault: () => void };
type Focusable = { focus: () => void };

const EMPTY_LEVELS: readonly string[] = [];
const MODEL_REASON_SHEET_LAYOUT = {
  maxInlineChoices: 7,
  maxPillLabelLength: 12,
  minSliderChoices: 3,
  maxSliderChoices: 8,
} as const;
const THINKING_LEVEL_RANKS: Readonly<Record<string, number>> = {
  auto: 0,
  none: 1,
  off: 1,
  disabled: 1,
  minimal: 2,
  min: 2,
  light: 2,
  low: 3,
  medium: 4,
  med: 4,
  balanced: 4,
  normal: 4,
  default: 4,
  high: 5,
  deep: 5,
  xhigh: 6,
  extrahigh: 6,
  veryhigh: 6,
  max: 7,
  maximum: 7,
  extreme: 7,
  ultra: 7,
};
const NUMERIC_BUDGET_PATTERN = /^(\d+(?:\.\d+)?)([km])?$/;

const PROVIDER_GLYPH_SIZE = 16;
const CONTEXT_GAP = 8;
const MODEL_TRIGGER_MIN_LABEL_WIDTH = 92;
const REASONING_LABEL_MIN_WIDTH = 340;

const SLIDER_TRACK_HEIGHT = 28;
const SLIDER_TRACK_INSET = 2;
const SLIDER_THUMB_SIZE = SLIDER_TRACK_HEIGHT - SLIDER_TRACK_INSET * 2;
const SLIDER_TRAVEL_EDGE = SLIDER_TRACK_INSET + SLIDER_THUMB_SIZE / 2;
const SLIDER_DOT_SIZE = 6;

function safeReason(raw: string | undefined, t: Translate): string {
  return localizeMessage(safeModelReason(raw, t('modelUnavailableFallback')), t);
}

function normalizeRankToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function resolveEffortRank(choice: ReasoningChoice): number | null {
  return (
    THINKING_LEVEL_RANKS[normalizeRankToken(choice.value)] ??
    THINKING_LEVEL_RANKS[normalizeRankToken(choice.label)] ??
    null
  );
}

function resolveNumericBudget(raw: string): number | null {
  const token = normalizeRankToken(raw)
    .replace(/tokens?$/i, '')
    .replace(/,/g, '');
  if (token === 'off' || token === 'none' || token === 'disabled') return 0;
  const match = NUMERIC_BUDGET_PATTERN.exec(token);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  if (match[2] === 'k') return base * 1_000;
  if (match[2] === 'm') return base * 1_000_000;
  return base;
}

function isStrictlyIncreasing(values: readonly (number | null)[]): boolean {
  let previous = -Infinity;
  for (const value of values) {
    if (value === null || value <= previous) return false;
    previous = value;
  }
  return true;
}

function isOrderedReasoningRange(choices: readonly ReasoningChoice[]): boolean {
  if (
    choices.length < MODEL_REASON_SHEET_LAYOUT.minSliderChoices ||
    choices.length > MODEL_REASON_SHEET_LAYOUT.maxSliderChoices
  ) {
    return false;
  }
  if (isStrictlyIncreasing(choices.map(resolveEffortRank))) return true;
  return isStrictlyIncreasing(
    choices.map(
      (choice) => resolveNumericBudget(choice.value) ?? resolveNumericBudget(choice.label),
    ),
  );
}

function resolveReasoningSheetLayout(choices: readonly ReasoningChoice[]): ReasoningSheetLayout {
  if (isOrderedReasoningRange(choices)) return 'slider';
  if (choices.length > MODEL_REASON_SHEET_LAYOUT.maxInlineChoices) return 'radioList';
  const fitsPills = choices.every(
    (choice) => choice.label.length <= MODEL_REASON_SHEET_LAYOUT.maxPillLabelLength,
  );
  return fitsPills ? 'pills' : 'radioList';
}

function resolveSliderFraction(index: number, count: number): number {
  if (count <= 1) return 0;
  return Math.max(0, Math.min(count - 1, index)) / (count - 1);
}

function webKeyProps(
  index: number,
  focusableIndex: number,
  selected: boolean,
  onKeyDown: (event: WebKeyEvent, index: number) => void,
): Partial<PressableProps> {
  if (typeof document === 'undefined') return {};
  return {
    tabIndex: index === focusableIndex ? 0 : -1,
    'aria-checked': selected,
    onKeyDown: (event: WebKeyEvent) => onKeyDown(event, index),
  } as unknown as Partial<PressableProps>;
}

function ProviderGlyph({ label, color }: { readonly label?: string; readonly color: string }) {
  const normalized = (label ?? '').trim().toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/);
  if (tokens.includes('pi') || tokens.includes('omp')) {
    return <Pi size={PROVIDER_GLYPH_SIZE} color={color} />;
  }
  if (normalized.includes('claude')) return <Sparkles size={PROVIDER_GLYPH_SIZE} color={color} />;
  return <Bot size={PROVIDER_GLYPH_SIZE} color={color} />;
}

function resolveSelection(models: readonly ModelOption[], selection: ModelSelection, t: Translate) {
  const selectedModel =
    selection.modelId === undefined
      ? undefined
      : models.find((model) => model.id === selection.modelId);
  const levels = selectedModel?.reasoningLevels ?? EMPTY_LEVELS;
  const selectedLevel = selection.reasoningLevel;
  const effectiveLevel =
    selectedLevel !== undefined && levels.includes(selectedLevel) ? selectedLevel : levels[0];
  const showReasoning = selectedModel?.status === 'ready' && levels.length > 0;
  const modelLabel = selectedModel?.label;
  const unavailableReason =
    selectedModel?.status === 'unavailable'
      ? safeReason(selectedModel.unavailableReason, t)
      : undefined;
  return {
    effectiveLevel,
    levels,
    modelLabel,
    modelState: unavailableReason ? t('unavailableSuffix') : '',
    selectedModel,
    showReasoning,
    unavailableReason,
  };
}

interface SelectorTriggerProps {
  hint?: string;
  icon?: ReactNode;
  value?: string;
  accessibilityLabel: string;
  open: boolean;
  disabled: boolean;
  busy: boolean;
  iconOnly?: boolean;
  showChevron?: boolean;
  onPress: () => void;
}

function SelectorTrigger(props: SelectorTriggerProps) {
  const {
    icon,
    value,
    accessibilityLabel,
    open,
    disabled,
    busy,
    iconOnly = false,
    showChevron = false,
    onPress,
  } = props;
  const colors = useTheme();
  const { controlHeight, touch } = useLayout();
  const triggerStyle = iconOnly
    ? { width: controlHeight, height: controlHeight, minWidth: controlHeight }
    : {
        minHeight: controlHeight,
        maxWidth: '100%' as const,
        flexShrink: 1,
        ...(touch ? { minWidth: controlHeight } : {}),
      };
  return (
    <PressHighlight
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      accessibilityLabel={accessibilityLabel}
      tooltip={props.hint ?? accessibilityLabel}
      accessibilityHint={props.hint}
      accessibilityState={{ expanded: open, disabled: disabled || busy, busy }}
      className={[
        'min-w-0 max-w-full flex-row items-center rounded-md border border-transparent',
        iconOnly ? 'justify-center' : 'gap-1 px-2',
      ].join(' ')}
      style={triggerStyle}
      hoverStyle={{ backgroundColor: colors.surface2 }}
      highlightStyle={{ backgroundColor: colors.interactionPressed }}
    >
      {icon ? (
        <View
          accessible={false}
          style={{ width: PROVIDER_GLYPH_SIZE, height: PROVIDER_GLYPH_SIZE }}
          className="shrink-0 items-center justify-center"
        >
          {icon}
        </View>
      ) : null}
      {!iconOnly && value !== undefined ? (
        <View className="min-w-0 shrink overflow-hidden">
          <NativeText
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              color: colors.foregroundMuted,
              fontFamily: typography.fontFamily.sans,
              fontSize: typography.fontSize.label,
              lineHeight: typography.lineHeight.label,
              fontWeight: typography.fontWeight.regular,
              flexShrink: 1,
            }}
          >
            {value}
          </NativeText>
        </View>
      ) : null}
      {!iconOnly && showChevron ? (
        <View accessible={false} className="shrink-0 items-center justify-center">
          <ChevronDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

function useReasoningSelection(
  choices: readonly ReasoningChoice[],
  value: string,
  onChange: (value: string) => void,
) {
  const optionRefs = useRef<Array<Focusable | null>>([]);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const selectedIndex = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value),
  );

  function selectIndex(index: number): void {
    const choice = choices[index];
    if (!choice) return;
    optionRefs.current[index]?.focus();
    if (choice.value !== value) onChange(choice.value);
  }

  function handleKeyDown(event: WebKeyEvent, index: number): void {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      selectIndex((index + 1) % choices.length);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectIndex((index - 1 + choices.length) % choices.length);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      selectIndex(event.key === 'Home' ? 0 : choices.length - 1);
    }
  }

  return { focusedIndex, handleKeyDown, optionRefs, selectIndex, selectedIndex, setFocusedIndex };
}

interface ReasoningSliderProps {
  readonly label: string;
  readonly choices: readonly ReasoningChoice[];
  readonly value: string;
  readonly onChange: (value: string) => void;
}

function ReasoningSlider({ label, choices, value, onChange }: ReasoningSliderProps) {
  const colors = useTheme();
  const t = useMessages();
  const { controlHeight } = useLayout();
  const { focusedIndex, handleKeyDown, optionRefs, selectIndex, selectedIndex, setFocusedIndex } =
    useReasoningSelection(choices, value, onChange);
  const fraction = resolveSliderFraction(selectedIndex, choices.length);
  const selectedLabel = choices[selectedIndex]?.label ?? label;
  const hitHeight = Math.max(36, controlHeight);

  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <View accessible={false} className="items-center justify-center">
          <Brain size={PROVIDER_GLYPH_SIZE} color={colors.foregroundMuted} />
        </View>
        <Text variant="label" muted>
          {label}
        </Text>
        <View className="min-w-0 flex-1" />
        <Text variant="label">{selectedLabel}</Text>
      </View>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={label}
        testID="model-reasoning-slider"
      >
        <View style={{ height: hitHeight, justifyContent: 'center', position: 'relative' }}>
          <View
            pointerEvents="none"
            style={{
              height: SLIDER_TRACK_HEIGHT,
              borderRadius: SLIDER_TRACK_HEIGHT / 2,
              backgroundColor: colors.border,
              overflow: 'hidden',
              paddingHorizontal: SLIDER_TRAVEL_EDGE,
            }}
          >
            <View style={{ flex: 1, justifyContent: 'center' }}>
              {selectedIndex > 0 ? (
                <View
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    bottom: 0,
                    width: `${fraction * 100}%`,
                  }}
                >
                  <View
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: -SLIDER_TRAVEL_EDGE,
                      right: -SLIDER_TRAVEL_EDGE,
                      borderRadius: SLIDER_TRACK_HEIGHT / 2,
                      backgroundColor: colors.accent,
                    }}
                  />
                </View>
              ) : null}
              {choices.map((choice, index) => (
                <View
                  key={choice.value}
                  style={{
                    position: 'absolute',
                    left: `${resolveSliderFraction(index, choices.length) * 100}%`,
                    width: SLIDER_DOT_SIZE,
                    height: SLIDER_DOT_SIZE,
                    borderRadius: SLIDER_DOT_SIZE / 2,
                    marginLeft: -SLIDER_DOT_SIZE / 2,
                    backgroundColor:
                      index < selectedIndex ? colors.onAccent : colors.foregroundMuted,
                    opacity: index < selectedIndex ? 0.5 : 0.75,
                  }}
                />
              ))}
              <View
                style={{
                  position: 'absolute',
                  left: `${fraction * 100}%`,
                  width: SLIDER_THUMB_SIZE,
                  height: SLIDER_THUMB_SIZE,
                  borderRadius: SLIDER_THUMB_SIZE / 2,
                  marginLeft: -SLIDER_THUMB_SIZE / 2,
                  backgroundColor: colors.onAccent,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              />
            </View>
          </View>
          <View
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              flexDirection: 'row',
            }}
          >
            {choices.map((choice, index) => {
              const selected = index === selectedIndex;
              const focused = focusedIndex === index;
              return (
                <Pressable
                  key={choice.value}
                  ref={(node) => {
                    optionRefs.current[index] = node as unknown as Focusable | null;
                  }}
                  accessibilityRole="radio"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ checked: selected }}
                  accessibilityActions={[
                    { name: 'increment', label: t('nextOption') },
                    { name: 'decrement', label: t('previousOption') },
                  ]}
                  onAccessibilityAction={(event) => {
                    if (event.nativeEvent.actionName === 'increment') {
                      selectIndex((index + 1) % choices.length);
                    }
                    if (event.nativeEvent.actionName === 'decrement') {
                      selectIndex((index - 1 + choices.length) % choices.length);
                    }
                  }}
                  onPress={() => selectIndex(index)}
                  onFocus={() => setFocusedIndex(index)}
                  onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
                  testID={`model-reasoning-${choice.value}`}
                  style={[
                    { flex: 1, height: '100%' },
                    focused
                      ? {
                          borderRadius: 16,
                          boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
                        }
                      : null,
                  ]}
                  {...webKeyProps(index, selectedIndex, selected, handleKeyDown)}
                />
              );
            })}
          </View>
        </View>
        <View className="flex-row items-center justify-between px-1">
          <Text variant="caption" muted>
            {choices[0]?.label}
          </Text>
          <Text variant="caption" muted>
            {choices[choices.length - 1]?.label}
          </Text>
        </View>
      </View>
    </View>
  );
}

interface ReasoningRadioListProps {
  readonly label: string;
  readonly choices: readonly ReasoningChoice[];
  readonly value: string;
  readonly onChange: (value: string) => void;
}

function ReasoningRadioList({ label, choices, value, onChange }: ReasoningRadioListProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const { focusedIndex, handleKeyDown, optionRefs, selectIndex, selectedIndex, setFocusedIndex } =
    useReasoningSelection(choices, value, onChange);

  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <View accessible={false} className="items-center justify-center">
          <Brain size={PROVIDER_GLYPH_SIZE} color={colors.foregroundMuted} />
        </View>
        <Text variant="label" muted>
          {label}
        </Text>
      </View>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={label}
        testID="model-reasoning-list"
        className="gap-1"
      >
        {choices.map((choice, index) => {
          const selected = index === selectedIndex;
          return (
            <Pressable
              key={choice.value}
              ref={(node) => {
                optionRefs.current[index] = node as unknown as Focusable | null;
              }}
              accessibilityRole="radio"
              accessibilityLabel={choice.label}
              accessibilityState={{ checked: selected }}
              onPress={() => selectIndex(index)}
              onFocus={() => setFocusedIndex(index)}
              onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
              testID={`model-reasoning-${choice.value}`}
              className={[
                'flex-row items-center gap-3 rounded-md px-3',
                selected ? 'bg-accentSoft' : 'bg-transparent',
              ].join(' ')}
              style={[
                { minHeight: controlHeight },
                focusedIndex === index
                  ? {
                      borderColor: colors.borderFocus,
                      boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
                    }
                  : null,
              ]}
              {...webKeyProps(index, selectedIndex, selected, handleKeyDown)}
            >
              <Text variant="label">{choice.label}</Text>
              <View className="min-w-0 flex-1" />
              {selected ? (
                <Check size={metrics.iconSize.sm} color={colors.foregroundMuted} />
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

interface ReasoningSheetControlProps {
  readonly choices: readonly ReasoningChoice[];
  readonly value: string;
  readonly onChange: (value: string) => void;
}

function ReasoningSheetControl({ choices, value, onChange }: ReasoningSheetControlProps) {
  const t = useMessages();
  const layout = resolveReasoningSheetLayout(choices);
  const label = t('reasoningLevel');
  if (layout === 'slider') {
    return <ReasoningSlider label={label} choices={choices} value={value} onChange={onChange} />;
  }
  if (layout === 'pills') {
    return (
      <View className="gap-1">
        <SegmentedControl
          label={label}
          options={choices}
          value={value}
          onChange={onChange}
          testID="model-reasoning-pills"
        />
      </View>
    );
  }
  return <ReasoningRadioList label={label} choices={choices} value={value} onChange={onChange} />;
}

/** Per-session model and reasoning selector. Writes only through `onChange`. */
export function ModelSelector({ models, ...props }: ModelSelectorProps) {
  const t = useMessages();
  if (models === null)
    return (
      <View className="w-full min-w-0">
        <LoadingState label={t('loadingModels')} />
      </View>
    );
  return <LoadedSelector {...props} models={models} />;
}

function useMenuState(input: {
  readonly models: readonly ModelOption[];
  readonly showReasoning: boolean;
  readonly openSignal: number;
  readonly inactive: boolean;
  readonly rootRef: RefObject<View | null>;
  readonly onOpenPicker?: () => void;
}) {
  const { models, showReasoning, openSignal, inactive, rootRef, onOpenPicker } = input;
  const [openMenu, setOpenMenu] = useState<'model' | 'reasoning' | null>(null);
  const handledOpenSignal = useRef(openSignal);
  const onOpenPickerRef = useRef(onOpenPicker);
  onOpenPickerRef.current = onOpenPicker;

  useEffect(() => {
    if (inactive || models.length === 0 || (openMenu === 'reasoning' && !showReasoning)) {
      setOpenMenu(null);
    }
  }, [inactive, models.length, openMenu, showReasoning]);

  useEffect(() => {
    if (handledOpenSignal.current === openSignal) return;
    handledOpenSignal.current = openSignal;
    if (inactive) return;
    if (models.length > 0) {
      onOpenPickerRef.current?.();
      setOpenMenu('model');
      return;
    }
    const node: unknown = rootRef.current;
    if (typeof HTMLElement !== 'undefined' && node instanceof HTMLElement) {
      node.querySelector<HTMLElement>('button, [role="button"]')?.focus();
    }
  }, [inactive, models.length, openSignal, rootRef]);

  function openMenuFor(menu: 'model' | 'reasoning'): void {
    if (inactive) return;
    if (openMenu === menu) {
      setOpenMenu(null);
      return;
    }
    if (menu === 'model') onOpenPickerRef.current?.();
    setOpenMenu(menu);
  }
  function closeMenu(menu: 'model' | 'reasoning'): void {
    setOpenMenu((current) => (current === menu ? null : current));
  }
  return { closeMenu, openMenu, openMenuFor, setOpenMenu };
}

function resolveToolbarPresentation(input: {
  readonly compact: boolean;
  readonly controlHeight: number;
  readonly contextSize: number;
  readonly availableWidth: number | null;
  readonly showReasoning: boolean;
  readonly effectiveLevel: string | undefined;
  readonly reasoningChoices: readonly ReasoningChoice[];
  readonly t: Translate;
}) {
  const { compact, controlHeight, contextSize, availableWidth, showReasoning } = input;
  const showReasoningTrigger = !compact && showReasoning;
  const reasoningReservedWidth = showReasoningTrigger ? controlHeight + CONTEXT_GAP : 0;
  const modelBudget =
    availableWidth === null
      ? Number.POSITIVE_INFINITY
      : availableWidth - contextSize - CONTEXT_GAP - reasoningReservedWidth;
  const showModelLabel = modelBudget >= MODEL_TRIGGER_MIN_LABEL_WIDTH;
  const showReasoningLabel =
    showReasoningTrigger &&
    (availableWidth === null || availableWidth >= REASONING_LABEL_MIN_WIDTH);
  const reasoningLabel =
    input.effectiveLevel === undefined
      ? input.t('defaultReasoning')
      : localizeMessage(formatReasoningLabel(input.effectiveLevel), input.t);
  const reasoningValue = input.effectiveLevel ?? input.reasoningChoices[0]?.value ?? '';
  return {
    reasoningLabel,
    reasoningValue,
    showModelLabel,
    showReasoningLabel,
    showReasoningTrigger,
  };
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- toolbar selection and menu wiring
function LoadedSelector(props: ModelSelectorProps & { models: readonly ModelOption[] }) {
  const {
    models,
    selection,
    onChange,
    onConfigure,
    busy = false,
    disabled = false,
    openSignal = 0,
    contextUsedTokens,
    onOpenPicker,
  } = props;
  const colors = useTheme();
  const layout = useLayout();
  const { compact, controlHeight, smallHeight } = layout;
  const composerConfiguration = useComposerConfiguration();
  const t = useMessages();
  const configure = onConfigure ?? composerConfiguration?.onConfigure;
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  const rootRef = useRef<View>(null);
  const missingModel: readonly ModelOption[] =
    selection.modelId !== undefined && !models.some((model) => model.id === selection.modelId)
      ? [
          {
            id: selection.modelId,
            label: selection.modelId,
            status: 'unavailable',
            unavailableReason: 'missing',
          },
        ]
      : [];
  const displayModels: readonly ModelOption[] =
    missingModel.length === 0 ? models : [...missingModel, ...models];
  const resolved = resolveSelection(displayModels, selection, t);
  const inactive = disabled || busy;
  const { closeMenu, openMenu, openMenuFor, setOpenMenu } = useMenuState({
    models: displayModels,
    showReasoning: resolved.showReasoning && !compact,
    openSignal,
    inactive,
    rootRef,
    ...(onOpenPicker !== undefined ? { onOpenPicker } : {}),
  });

  function selectModel(value: string): void {
    const next = displayModels.find((model) => model.id === value);
    if (!next || next.status !== 'ready') return;
    const level = next.reasoningLevels?.[0];
    onChange(
      level === undefined ? { modelId: next.id } : { modelId: next.id, reasoningLevel: level },
    );
    setOpenMenu(null);
  }
  function updateReasoningLevel(value: string): void {
    onChange({ ...selection, reasoningLevel: value });
  }
  function selectReasoningLevel(value: string): void {
    updateReasoningLevel(value);
    setOpenMenu(null);
  }
  function handleLayout(event: LayoutChangeEvent): void {
    const nextWidth = Math.max(0, event.nativeEvent.layout.width);
    setAvailableWidth((current) => (current === nextWidth ? current : nextWidth));
  }

  if (displayModels.length === 0) {
    return (
      <View ref={rootRef} className="w-full min-w-0 flex-row flex-wrap items-center gap-2">
        <View className="min-w-0 max-w-full shrink">
          <Text variant="caption" muted>
            {t('noModels')}
          </Text>
        </View>
        {configure ? (
          <Button
            variant="outline"
            size="sm"
            onPress={configure}
            disabled={inactive}
            hint={t('modelHint')}
          >
            {t('configure')}
          </Button>
        ) : null}
      </View>
    );
  }

  const modelOptions: readonly AnchoredMenuOption[] = groupModelOptions(
    displayModels,
    '',
    t('otherModels'),
  ).flatMap((group) =>
    group.models.map((model) => ({
      value: model.id,
      label: model.label,
      group: group.providerLabel,
      searchText: `${model.id} ${group.providerLabel}`,
      description:
        model.status === 'unavailable'
          ? t('unavailableModelDescription', {
              reason: safeReason(model.unavailableReason, t),
            })
          : undefined,
      badge: model.stale ? { label: t('stale'), tone: 'warning' as const } : undefined,
      disabled: model.status !== 'ready',
    })),
  );
  const thinkingIcon = <Brain size={metrics.iconSize.sm} color={colors.foreground} />;
  const reasoningChoices: readonly ReasoningChoice[] = resolved.levels.map((level) => ({
    value: level,
    label: localizeMessage(formatReasoningLabel(level), t),
  }));
  const reasoningOptions: readonly AnchoredMenuOption[] = reasoningChoices.map((choice) => ({
    ...choice,
    leadingIcon: thinkingIcon,
  }));
  const providerLabel = resolved.selectedModel?.providerLabel?.trim();
  const {
    reasoningLabel,
    reasoningValue,
    showModelLabel,
    showReasoningLabel,
    showReasoningTrigger,
  } = resolveToolbarPresentation({
    compact,
    controlHeight,
    contextSize: smallHeight,
    availableWidth,
    showReasoning: resolved.showReasoning,
    effectiveLevel: resolved.effectiveLevel,
    reasoningChoices,
    t,
  });
  const reasoningSheetExtra =
    resolved.showReasoning && reasoningChoices.length > 0 ? (
      <ReasoningSheetControl
        choices={reasoningChoices}
        value={reasoningValue}
        onChange={updateReasoningLevel}
      />
    ) : null;

  return (
    <View ref={rootRef} onLayout={handleLayout} className="w-full min-w-0 gap-1">
      <View className="w-full min-w-0 flex-row items-center gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <AnchoredMenu
            open={openMenu === 'model'}
            onClose={() => closeMenu('model')}
            sheetExtra={reasoningSheetExtra}
            trigger={
              <SelectorTrigger
                icon={<ProviderGlyph label={providerLabel} color={colors.foregroundMuted} />}
                value={resolved.modelLabel ?? t('select')}
                hint={t('modelHint')}
                accessibilityLabel={
                  t('modelName', { name: resolved.modelLabel ?? t('select') }) + resolved.modelState
                }
                open={openMenu === 'model'}
                disabled={disabled}
                busy={busy}
                iconOnly={!showModelLabel}
                showChevron={!compact && showModelLabel}
                onPress={() => openMenuFor('model')}
              />
            }
            label={t('model')}
            options={modelOptions}
            value={selection.modelId}
            onSelect={selectModel}
            searchable
            searchLabel={t('searchModels')}
            searchAction={
              configure && (
                <IconButton
                  label={t('modelSettings')}
                  size="sm"
                  icon={<Settings size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
                  onPress={() => {
                    closeMenu('model');
                    configure();
                  }}
                />
              )
            }
            searchPlaceholder={t('modelQuery')}
            emptyMessage={t('noMatch')}
          />
          {showReasoningTrigger ? (
            <AnchoredMenu
              open={openMenu === 'reasoning'}
              onClose={() => closeMenu('reasoning')}
              trigger={
                <SelectorTrigger
                  icon={<Brain size={PROVIDER_GLYPH_SIZE} color={colors.foregroundMuted} />}
                  value={reasoningLabel}
                  hint={t('reasoningHint')}
                  accessibilityLabel={t('reasoningAccessibility', { label: reasoningLabel })}
                  open={openMenu === 'reasoning'}
                  disabled={disabled}
                  busy={busy}
                  iconOnly={!showReasoningLabel}
                  showChevron={showReasoningLabel}
                  onPress={() => openMenuFor('reasoning')}
                />
              }
              label={t('reasoningLevel')}
              options={reasoningOptions}
              value={resolved.effectiveLevel}
              onSelect={selectReasoningLevel}
            />
          ) : null}
        </View>
        <ModelContext
          contextWindow={resolved.selectedModel?.contextWindow}
          usedTokens={contextUsedTokens}
        />
      </View>
      {resolved.unavailableReason ? (
        <View className="min-w-0 flex-row flex-wrap items-center gap-2">
          <StatusBadge label={t('unavailable')} tone="danger" />
          {resolved.selectedModel?.stale ? <StatusBadge label={t('stale')} tone="warning" /> : null}
          <View className="min-w-0 max-w-full shrink">
            <Text variant="caption" muted>
              {resolved.selectedModel?.unavailableReason === 'stale'
                ? t('staleHelp')
                : resolved.unavailableReason}
            </Text>
          </View>
          {configure ? (
            <Button
              variant="outline"
              size="sm"
              onPress={configure}
              disabled={inactive}
              hint={t('modelHint')}
            >
              {t('configure')}
            </Button>
          ) : null}
        </View>
      ) : null}
      {selection.modelId === undefined ? (
        <Text variant="caption" muted>
          {t('choose')}
        </Text>
      ) : null}
    </View>
  );
}
