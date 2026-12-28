// New file (not derived from Paseo): renders normalized learning documents in reading order with
// shared Markdown, accessible choice controls and host-owned reveal, hint and submission hooks.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View, type PressableProps } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import {
  learningDocumentText,
  type LearningBlock,
  type LearningCodeTraceBlock,
  type LearningDocument,
  type LearningMatchingBlock,
  type LearningOption,
  type LearningOrderingBlock,
} from '@ophinion/protocol/llm';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, radii, spacing, type Colors } from '../../../tokens';
import { Button } from '../controls/button';
import { AnimatedPressable, useControlMotion } from '../controls/control-motion';
import { Inline, Section, Stack, Text } from '../layout';
import { focusTarget } from '../layout/focus-target';
import { MarkdownRenderer } from '../markdown';
import { writeMessageClipboard } from '../shell/message-clipboard';
import { LearningWidget } from '../tutor/learning-widget';
import { learningWidgetAvailable } from '../tutor/learning-widget-model';
import {
  COPY_EXERCISE_LABEL,
  EXERCISE_COPIED_LABEL,
  EXAMPLE_SECTION_TITLE,
  HINT_ACTION_LABEL,
  NOT_SELECTED_OPTION_LABEL,
  REVEAL_REFERENCE_LABEL,
  SELECTED_OPTION_LABEL,
  WIDGET_UNAVAILABLE_NOTE,
} from './copy';
import {
  activeLearningInteraction,
  blockFallbackText,
  documentIsStructured,
  isSpecialistBlock,
  learningSelection,
  selectSingleOption,
  toggleMultiSelection,
} from './learning-document-logic';
import type { LearningInteraction, StudyStep } from './types';

interface WebKeyEvent {
  readonly key: string;
  preventDefault: () => void;
}

type OptionKind = 'radio' | 'checkbox';

const DISABLED_OPACITY = 0.5;
const NOOP_SELECT: (ids: readonly string[]) => void = () => undefined;

function optionRowStyle(input: {
  readonly selected: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
  readonly focused: boolean;
  readonly disabled: boolean;
  readonly colors: Colors;
  readonly minHeight: number;
}) {
  let backgroundColor = input.selected ? input.colors.accentSoft : input.colors.surface1;
  if (input.hovered && !input.disabled) backgroundColor = input.colors.surface2;
  if (input.pressed && !input.disabled) backgroundColor = input.colors.interactionPressed;
  return [
    {
      width: '100%' as const,
      minHeight: input.minHeight,
      flexDirection: 'row' as const,
      alignItems: 'flex-start' as const,
      gap: spacing[3],
      borderRadius: radii.md,
      borderWidth: metrics.borderWidth,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
      borderColor: input.selected ? input.colors.accent : input.colors.borderControl,
      backgroundColor,
    },
    input.focused && !input.disabled
      ? {
          borderColor: input.colors.borderFocus,
          boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${input.colors.accent}`,
        }
      : null,
    input.disabled ? { opacity: DISABLED_OPACITY } : null,
  ];
}

function OptionIndicator({
  kind,
  selected,
}: {
  readonly kind: OptionKind;
  readonly selected: boolean;
}) {
  const colors = useTheme();
  if (kind === 'radio') {
    return (
      <View
        accessible={false}
        aria-hidden
        className="items-center justify-center rounded-full"
        style={{
          width: metrics.iconSize.md,
          height: metrics.iconSize.md,
          marginTop: spacing[1],
          borderWidth: metrics.borderWidth,
          borderColor: selected ? colors.accent : colors.borderControl,
          backgroundColor: colors.surface1,
        }}
      >
        {selected ? (
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: colors.accent,
            }}
          />
        ) : null}
      </View>
    );
  }
  return (
    <View
      accessible={false}
      aria-hidden
      className="items-center justify-center rounded-sm"
      style={{
        width: metrics.iconSize.md,
        height: metrics.iconSize.md,
        marginTop: spacing[1],
        borderWidth: metrics.borderWidth,
        borderColor: selected ? colors.accent : colors.borderControl,
        backgroundColor: selected ? colors.accent : colors.surface1,
      }}
    >
      {selected ? <Check size={metrics.iconSize.sm} color={colors.onAccent} /> : null}
    </View>
  );
}

function OptionContent({
  label,
  occurrenceKey,
}: {
  readonly label: string;
  readonly occurrenceKey: string;
}) {
  return (
    <View accessible={false} aria-hidden pointerEvents="none" className="min-w-0 flex-1">
      <MarkdownRenderer
        text={label}
        compact
        selectable={false}
        destinations="https"
        occurrenceKey={occurrenceKey}
      />
    </View>
  );
}

interface InteractiveOptionRowProps {
  readonly kind: OptionKind;
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly tabIndex: number;
  readonly occurrenceKey: string;
  readonly testID?: string;
  readonly registerRef?: (node: unknown) => void;
  readonly onPress: () => void;
  readonly onKeyDown?: (event: WebKeyEvent) => void;
}

function InteractiveOptionRow({
  kind,
  label,
  selected,
  disabled,
  tabIndex,
  occurrenceKey,
  testID,
  registerRef,
  onPress,
  onKeyDown,
}: InteractiveOptionRowProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focused, setFocused] = useState(false);
  const motionStyle = useControlMotion({ pressed, hovered, disabled, pressScale: 0.99 });
  const webProps =
    typeof document === 'undefined'
      ? {}
      : ({
          tabIndex: disabled ? -1 : tabIndex,
          'aria-checked': selected,
          onKeyDown: (event: WebKeyEvent) => {
            if (!disabled) onKeyDown?.(event);
          },
        } as unknown as Partial<PressableProps>);

  return (
    <AnimatedPressable
      ref={(node: unknown) => registerRef?.(node)}
      accessibilityRole={kind}
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled }}
      aria-checked={selected}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      onPress={() => {
        if (!disabled) onPress();
      }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      {...webProps}
      testID={testID}
      className="w-full min-w-0 outline-none"
      style={[
        optionRowStyle({
          selected,
          hovered,
          pressed,
          focused,
          disabled,
          colors,
          minHeight: controlHeight,
        }),
        motionStyle,
      ]}
    >
      <OptionIndicator kind={kind} selected={selected} />
      <OptionContent label={label} occurrenceKey={occurrenceKey} />
    </AnimatedPressable>
  );
}

interface StaticOptionRowProps {
  readonly kind: OptionKind;
  readonly label: string;
  readonly selected: boolean;
  readonly occurrenceKey: string;
}

function StaticOptionRow({ kind, label, selected, occurrenceKey }: StaticOptionRowProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${selected ? SELECTED_OPTION_LABEL.toLowerCase() : NOT_SELECTED_OPTION_LABEL.toLowerCase()}`}
      accessibilityState={{ checked: selected }}
      className="w-full min-w-0"
      style={optionRowStyle({
        selected,
        hovered: false,
        pressed: false,
        focused: false,
        disabled: false,
        colors,
        minHeight: controlHeight,
      })}
    >
      <OptionIndicator kind={kind} selected={selected} />
      <View className="min-w-0 flex-1">
        <MarkdownRenderer
          text={label}
          compact
          selectable={false}
          destinations="https"
          occurrenceKey={occurrenceKey}
        />
      </View>
    </View>
  );
}

function GroupLabel({
  label,
  occurrenceKey,
}: {
  readonly label: string;
  readonly occurrenceKey: string;
}) {
  return (
    <View className="min-w-0">
      <MarkdownRenderer
        text={label}
        compact
        muted
        destinations="https"
        occurrenceKey={occurrenceKey}
      />
    </View>
  );
}

interface ChoiceBlockProps {
  readonly block: Extract<LearningBlock, { readonly kind: 'choice' }>;
  readonly selection: readonly string[];
  readonly interactive: boolean;
  readonly disabled: boolean;
  readonly occurrenceKey: string;
  readonly onSelect?: (ids: readonly string[]) => void;
}

function ChoiceBlock({
  block,
  selection,
  interactive,
  disabled,
  occurrenceKey,
  onSelect,
}: ChoiceBlockProps) {
  const optionRefs = useRef<Array<unknown>>([]);
  const selectedId = selection[0];
  const selectedIndex = block.options.findIndex((option) => option.id === selectedId);
  const tabbableIndex = selectedIndex >= 0 ? selectedIndex : 0;

  function selectIndex(index: number, focus: boolean) {
    if (!interactive || disabled) return;
    const option = block.options[index];
    if (option === undefined) return;
    if (focus) focusTarget(optionRefs.current[index]);
    if (option.id !== selectedId) onSelect?.(selectSingleOption(option.id));
  }

  function handleKeyDown(event: WebKeyEvent, index: number) {
    if (!interactive || disabled) return;
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (forward || backward) {
      event.preventDefault();
      const next = (index + (forward ? 1 : -1) + block.options.length) % block.options.length;
      selectIndex(next, true);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      selectIndex(event.key === 'Home' ? 0 : block.options.length - 1, true);
      return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      selectIndex(index, false);
    }
  }

  return (
    <View className="gap-2">
      <GroupLabel label={block.label} occurrenceKey={`${occurrenceKey}:label`} />
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={block.label}
        aria-disabled={disabled || undefined}
        className="gap-2"
        testID={`learning-choice-${block.id}`}
      >
        {block.options.map((option, index) => {
          const selected = option.id === selectedId;
          if (!interactive) {
            return (
              <StaticOptionRow
                key={option.id}
                kind="radio"
                label={option.label}
                selected={selected}
                occurrenceKey={`${occurrenceKey}:option:${option.id}`}
              />
            );
          }
          return (
            <InteractiveOptionRow
              key={option.id}
              kind="radio"
              label={option.label}
              selected={selected}
              disabled={disabled}
              tabIndex={index === tabbableIndex ? 0 : -1}
              occurrenceKey={`${occurrenceKey}:option:${option.id}`}
              testID={`learning-choice-${block.id}-option-${option.id}`}
              registerRef={(node) => {
                optionRefs.current[index] = node;
              }}
              onPress={() => selectIndex(index, false)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            />
          );
        })}
      </View>
    </View>
  );
}

interface MultiChoiceBlockProps {
  readonly block: Extract<LearningBlock, { readonly kind: 'multiChoice' }>;
  readonly selection: readonly string[];
  readonly interactive: boolean;
  readonly disabled: boolean;
  readonly occurrenceKey: string;
  readonly onSelect?: (ids: readonly string[]) => void;
}

function MultiChoiceBlock({
  block,
  selection,
  interactive,
  disabled,
  occurrenceKey,
  onSelect,
}: MultiChoiceBlockProps) {
  function toggle(option: LearningOption) {
    if (!interactive || disabled) return;
    onSelect?.(toggleMultiSelection(selection, option.id));
  }

  return (
    <View className="gap-2">
      <GroupLabel label={block.label} occurrenceKey={`${occurrenceKey}:label`} />
      <View
        role="group"
        accessibilityLabel={block.label}
        aria-disabled={disabled || undefined}
        className="gap-2"
        testID={`learning-multi-choice-${block.id}`}
      >
        {block.options.map((option) => {
          const selected = selection.includes(option.id);
          if (!interactive) {
            return (
              <StaticOptionRow
                key={option.id}
                kind="checkbox"
                label={option.label}
                selected={selected}
                occurrenceKey={`${occurrenceKey}:option:${option.id}`}
              />
            );
          }
          return (
            <InteractiveOptionRow
              key={option.id}
              kind="checkbox"
              label={option.label}
              selected={selected}
              disabled={disabled}
              tabIndex={0}
              occurrenceKey={`${occurrenceKey}:option:${option.id}`}
              testID={`learning-multi-choice-${block.id}-option-${option.id}`}
              onPress={() => toggle(option)}
              onKeyDown={(event) => {
                if (event.key === ' ' || event.key === 'Spacebar') {
                  event.preventDefault();
                  toggle(option);
                }
              }}
            />
          );
        })}
      </View>
    </View>
  );
}

interface SpecialistBlockProps {
  readonly block: LearningOrderingBlock | LearningMatchingBlock | LearningCodeTraceBlock;
  readonly selection: readonly string[];
  readonly learning: LearningInteraction | undefined;
  readonly widgets: readonly string[];
  readonly disabled: boolean;
}

function SpecialistBlock({ block, selection, learning, widgets, disabled }: SpecialistBlockProps) {
  return (
    <Stack gap={2}>
      <LearningWidget
        block={block}
        selection={selection}
        onSelect={learning?.onSelect ?? NOOP_SELECT}
        disabled={disabled}
        widgets={widgets}
      />
    </Stack>
  );
}

function CopyExerciseAction({ document }: { readonly document: LearningDocument }) {
  const [copied, setCopied] = useState(false);
  const writingRef = useRef(false);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    if (writingRef.current) return;
    writingRef.current = true;
    try {
      const written = await writeMessageClipboard(learningDocumentText(document));
      if (written) setCopied(true);
    } finally {
      writingRef.current = false;
    }
  }

  return (
    <Inline gap={2}>
      <Button
        variant="quiet"
        size="sm"
        onPress={() => void handleCopy()}
        testID="learning-copy-exercise"
      >
        {copied ? EXERCISE_COPIED_LABEL : COPY_EXERCISE_LABEL}
      </Button>
    </Inline>
  );
}

interface LearningDocumentViewProps {
  readonly document: LearningDocument;
  readonly step: StudyStep;
  readonly learning?: LearningInteraction;
  readonly widgets?: readonly string[];
  readonly disabled: boolean;
  readonly revealAllowed: boolean;
  readonly hideHints?: boolean;
  readonly hideAnswerPrompt?: boolean;
  readonly onReveal?: () => void;
}

export function LearningDocumentView({
  document,
  step,
  learning,
  widgets = [],
  disabled,
  revealAllowed,
  hideHints = false,
  hideAnswerPrompt = false,
  onReveal,
}: LearningDocumentViewProps) {
  const active = activeLearningInteraction(step, learning);
  const selection = learningSelection(step, active);
  const locked = disabled || active?.disabled === true;
  const specialistsSupported =
    active === undefined ||
    document.blocks.every(
      (block) =>
        !isSpecialistBlock(block) || learningWidgetAvailable(block.kind, block.widget, widgets),
    );
  const selectionInteractive = active !== undefined && specialistsSupported;
  const hasUnavailableSpecialist =
    active !== undefined &&
    document.blocks.some(
      (block) =>
        isSpecialistBlock(block) && !learningWidgetAvailable(block.kind, block.widget, widgets),
    );
  const showManualAdvice = hasUnavailableSpecialist && documentIsStructured(document);
  const occurrencePrefix = document.occurrenceId;
  const hasBlocks = Array.isArray(document.blocks) && document.blocks.length > 0;
  const fallback = hasBlocks ? '' : learningDocumentText(document);

  function renderBlock(block: LearningBlock) {
    const occurrenceKey = `${occurrencePrefix}:${block.id}`;
    switch (block.kind) {
      case 'markdown':
        return (
          <MarkdownRenderer text={block.text} destinations="https" occurrenceKey={occurrenceKey} />
        );
      case 'example':
        return (
          <Section title={EXAMPLE_SECTION_TITLE}>
            <MarkdownRenderer
              text={block.text}
              compact
              destinations="https"
              occurrenceKey={occurrenceKey}
            />
          </Section>
        );
      case 'hint':
        if (active === undefined || hideHints) return null;
        return (
          <Inline gap={2}>
            <Button
              variant="outline"
              size="sm"
              onPress={active.onHint}
              disabled={locked}
              testID={`learning-hint-${block.id}`}
            >
              {HINT_ACTION_LABEL}
            </Button>
          </Inline>
        );
      case 'reveal':
        if (!revealAllowed || onReveal === undefined) return null;
        return (
          <Inline gap={2}>
            <Button
              variant="outline"
              size="sm"
              onPress={onReveal}
              disabled={locked}
              testID={`learning-reveal-${block.id}`}
            >
              {REVEAL_REFERENCE_LABEL}
            </Button>
          </Inline>
        );
      case 'submit':
      case 'continue':
        return null;
      case 'input':
      case 'answer':
        if (hideAnswerPrompt) return null;
        return (
          <Text variant="body" measure>
            {block.label}
          </Text>
        );
      case 'choice':
        return (
          <ChoiceBlock
            block={block}
            selection={selection}
            interactive={selectionInteractive}
            disabled={locked}
            occurrenceKey={occurrenceKey}
            onSelect={active?.onSelect}
          />
        );
      case 'multiChoice':
        return (
          <MultiChoiceBlock
            block={block}
            selection={selection}
            interactive={selectionInteractive}
            disabled={locked}
            occurrenceKey={occurrenceKey}
            onSelect={active?.onSelect}
          />
        );
      case 'ordering':
      case 'matching':
      case 'codeTrace':
        return (
          <SpecialistBlock
            block={block}
            selection={selection}
            learning={active}
            widgets={widgets}
            disabled={locked || active === undefined}
          />
        );
      default: {
        const fallbackText = blockFallbackText(document, block as LearningBlock);
        return (
          <MarkdownRenderer
            text={fallbackText}
            compact
            destinations="https"
            occurrenceKey={occurrenceKey}
          />
        );
      }
    }
  }

  let content: ReactNode = null;
  if (hasBlocks) {
    content = document.blocks.flatMap((block) => {
      const rendered = renderBlock(block);
      if (rendered === null || rendered === undefined) return [];
      return [
        <View key={block.id} className="w-full min-w-0">
          {rendered}
        </View>,
      ];
    });
  } else if (fallback.trim().length > 0) {
    content = (
      <Text variant="body" measure>
        {fallback}
      </Text>
    );
  }

  return (
    <Stack gap={3}>
      {content}
      {showManualAdvice ? (
        <Text variant="caption" muted>
          {WIDGET_UNAVAILABLE_NOTE}
        </Text>
      ) : null}
      <CopyExerciseAction document={document} />
    </Stack>
  );
}
