/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/segmented-control.tsx.
 * Selection option class conventions adapted from React Native Reusables
 * (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/toggle-group.tsx and radio-group.tsx.
 * Paseo portions: Apache License, Version 2.0. React Native Reusables portions:
 * Copyright (c) 2025 Founded Labs, MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as Text } from '../../../theme/fonts';
import { useRef, useState } from 'react';
import { View, type PressableProps } from 'react-native';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { AnimatedPressable, useControlMotion } from './control-motion';
import { segmentedOptionTextVariants, segmentedOptionVariants } from './selection-variants';

export interface SegmentedControlOption<T extends string> {
  readonly label: string;
  readonly value: T;
}

export interface SegmentedControlProps<T extends string> {
  label: string;
  options: readonly SegmentedControlOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  testID?: string;
}

interface WebKeyEvent {
  readonly key: string;
  preventDefault: () => void;
}

interface Focusable {
  focus: () => void;
}

interface SegmentedOptionProps {
  readonly label: string;
  readonly selected: boolean;
  readonly tabIndex: number;
  readonly minHeight: number;
  readonly minWidth: number | undefined;
  readonly registerRef: (node: Focusable | null) => void;
  readonly onSelect: () => void;
  readonly onKeyDown: (event: WebKeyEvent) => void;
}

function SegmentedOption({
  label,
  selected,
  tabIndex,
  minHeight,
  minWidth,
  registerRef,
  onSelect,
  onKeyDown,
}: SegmentedOptionProps) {
  const colors = useTheme();
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focused, setFocused] = useState(false);
  const motionStyle = useControlMotion({ pressed, hovered, pressScale: 0.97 });
  let state: 'selected' | 'hover' | 'rest' = 'rest';
  if (selected) state = 'selected';
  else if (hovered) state = 'hover';
  const webProps = {
    tabIndex,
    'aria-checked': selected,
    onKeyDown,
  } as unknown as Partial<PressableProps>;

  return (
    <AnimatedPressable
      ref={(node: unknown) => registerRef(node as Focusable | null)}
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={() => {
        if (!selected) onSelect();
      }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      {...webProps}
      className={segmentedOptionVariants({ state })}
      style={[
        { minHeight, minWidth },
        pressed ? { backgroundColor: colors.interactionPressed } : null,
        focused
          ? {
              borderColor: colors.borderFocus,
              boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
            }
          : null,
        motionStyle,
      ]}
    >
      <Text className={segmentedOptionTextVariants({ selected })}>{label}</Text>
    </AnimatedPressable>
  );
}

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  testID,
}: SegmentedControlProps<T>) {
  const { controlHeight, touch } = useLayout();
  const optionRefs = useRef<Array<Focusable | null>>([]);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const focusableIndex = selectedIndex >= 0 ? selectedIndex : 0;

  function selectIndex(index: number) {
    const option = options[index];
    if (!option) return;
    optionRefs.current[index]?.focus();
    if (option.value !== value) onChange(option.value);
  }

  function handleKeyDown(event: WebKeyEvent, index: number) {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (forward || backward) {
      event.preventDefault();
      const next = (index + (forward ? 1 : -1) + options.length) % options.length;
      selectIndex(next);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      selectIndex(event.key === 'Home' ? 0 : options.length - 1);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      selectIndex(index);
    }
  }

  return (
    <View className="gap-2">
      <Text className="font-semibold uppercase tracking-wide text-caption text-foregroundMuted">
        {label}
      </Text>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={label}
        className="flex-row flex-wrap gap-1"
        testID={testID}
      >
        {options.map((option, index) => (
          <SegmentedOption
            key={option.value}
            label={option.label}
            selected={option.value === value}
            tabIndex={index === focusableIndex ? 0 : -1}
            minHeight={controlHeight}
            minWidth={touch ? controlHeight : undefined}
            registerRef={(node) => {
              optionRefs.current[index] = node;
            }}
            onSelect={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          />
        ))}
      </View>
    </View>
  );
}
