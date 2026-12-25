/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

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

const OPTION_CLASSES = 'flex-row items-center justify-center rounded-md border px-3 py-1';

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  testID,
}: SegmentedControlProps<T>) {
  const colors = useTheme();
  const { controlHeight, touch } = useLayout();
  const [pressedIndex, setPressedIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);

  function selectIndex(index: number) {
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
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
          const pressed = pressedIndex === index;
          const focused = focusedIndex === index;
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ checked: selected }}
              aria-checked={selected}
              accessibilityActions={[
                { name: 'increment', label: 'Next option' },
                { name: 'decrement', label: 'Previous option' },
              ]}
              onAccessibilityAction={(event) => {
                const actionName = event.nativeEvent.actionName;
                if (actionName === 'increment') selectIndex((index + 1) % options.length);
                if (actionName === 'decrement') {
                  selectIndex((index - 1 + options.length) % options.length);
                }
              }}
              onPress={() => {
                if (!selected) onChange(option.value);
              }}
              onFocus={() => setFocusedIndex(index)}
              onBlur={() => setFocusedIndex((current) => (current === index ? null : current))}
              onPressIn={() => setPressedIndex(index)}
              onPressOut={() => setPressedIndex((current) => (current === index ? null : current))}
              className={[
                OPTION_CLASSES,
                selected ? 'border-accent bg-accentSoft' : 'border-borderControl bg-surface1',
              ].join(' ')}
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
