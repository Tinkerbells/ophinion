/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useRef, useState } from 'react';
import { Pressable, Text, View, type PressableProps } from 'react-native';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, typography } from '../../../tokens';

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

const OPTION_CLASSES = 'flex-row items-center justify-center rounded-md border px-3 py-1';

function optionBackgroundClass(selected: boolean, hovered: boolean): string {
  if (selected) return 'border-accent bg-accentSoft';
  if (hovered) return 'border-borderControl bg-surface2';
  return 'border-borderControl bg-surface1';
}

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  testID,
}: SegmentedControlProps<T>) {
  const colors = useTheme();
  const { controlHeight, touch } = useLayout();
  const optionRefs = useRef<Array<Focusable | null>>([]);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pressedIndex, setPressedIndex] = useState<number | null>(null);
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
      <Text
        className="font-semibold uppercase tracking-wide text-foregroundMuted"
        style={{ fontSize: typography.fontSize.caption, lineHeight: typography.lineHeight.caption }}
      >
        {label}
      </Text>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={label}
        className="flex-row flex-wrap gap-1"
        testID={testID}
      >
        {options.map((option, index) => {
          const selected = option.value === value;
          const hovered = hoveredIndex === index;
          const pressed = pressedIndex === index;
          const focused = focusedIndex === index;
          const background = optionBackgroundClass(selected, hovered);
          const webProps = {
            tabIndex: index === focusableIndex ? 0 : -1,
            'aria-checked': selected,
            onKeyDown: (event: WebKeyEvent) => handleKeyDown(event, index),
          } as unknown as Partial<PressableProps>;
          return (
            <Pressable
              key={option.value}
              ref={(node) => {
                optionRefs.current[index] = node as unknown as Focusable | null;
              }}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ checked: selected }}
              onPress={() => {
                if (!selected) onChange(option.value);
              }}
              onHoverIn={() => setHoveredIndex(index)}
              onHoverOut={() => setHoveredIndex((current) => (current === index ? null : current))}
              onFocus={() => setFocusedIndex(index)}
              onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
              onPressIn={() => setPressedIndex(index)}
              onPressOut={() => setPressedIndex((current) => (current === index ? null : current))}
              {...webProps}
              className={[OPTION_CLASSES, background].join(' ')}
              style={[
                { minHeight: controlHeight, minWidth: touch ? controlHeight : undefined },
                pressed ? { opacity: 0.85 } : null,
                focused
                  ? {
                      borderColor: colors.borderFocus,
                      boxShadow: `0 0 0 ${metrics.focusRingWidth}px ${colors.accent}`,
                    }
                  : null,
              ]}
            >
              <Text
                className={
                  selected
                    ? 'text-center font-semibold text-foreground'
                    : 'text-center text-foregroundMuted'
                }
                style={{
                  fontSize: typography.fontSize.label,
                  lineHeight: typography.lineHeight.label,
                }}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
