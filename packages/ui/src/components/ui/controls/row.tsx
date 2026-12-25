/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/press-row.tsx and press-highlight.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { cva } from 'class-variance-authority';
import Check from 'lucide-react-native/icons/check';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { PressHighlight } from './button';

const pressRowVariants = cva('flex-row items-center gap-3 rounded-md border-b border-border px-3', {
  variants: {
    selected: {
      true: 'bg-accentSoft',
      false: 'bg-transparent',
    },
  },
  defaultVariants: {
    selected: false,
  },
});

const pressRowTextVariants = cva('flex-1 text-label text-foreground', {
  variants: {
    selected: {
      true: 'font-semibold',
      false: '',
    },
  },
  defaultVariants: {
    selected: false,
  },
});

export interface PressRowProps {
  label: string;
  /** Omit to render a static row that may contain its own trailing controls. */
  onPress?: () => void;
  description?: string;
  trailing?: ReactNode;
  selected?: boolean;
  wrap?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  testID?: string;
}

export function PressRow({
  label,
  onPress,
  description,
  trailing,
  selected = false,
  wrap = false,
  disabled = false,
  icon,
  testID,
}: PressRowProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();
  const content = (
    <>
      {icon ? (
        <View accessible={false} className="items-center justify-center">
          {icon}
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <Text numberOfLines={wrap ? undefined : 1} className={pressRowTextVariants({ selected })}>
          {label}
        </Text>
        {description ? (
          <Text numberOfLines={wrap ? undefined : 2} className="text-caption text-foregroundMuted">
            {description}
          </Text>
        ) : null}
      </View>
      {trailing ? <View className="shrink-0 flex-row items-center gap-2">{trailing}</View> : null}
      {onPress ? (
        <View
          accessible={false}
          className="items-center justify-center"
          style={{ width: metrics.iconSize.sm }}
        >
          {selected ? <Check size={metrics.iconSize.sm} color={colors.accent} /> : null}
        </View>
      ) : null}
    </>
  );

  if (onPress === undefined) {
    return (
      <View
        className={pressRowVariants({ selected })}
        style={{ minHeight: controlHeight }}
        testID={testID}
      >
        {content}
      </View>
    );
  }

  return (
    <PressHighlight
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      accessibilityHint={description}
      accessibilityState={{ selected }}
      accessibilityCurrent={selected ? 'true' : undefined}
      testID={testID}
      className={pressRowVariants({ selected })}
      style={{ minHeight: controlHeight }}
      hoverStyle={selected ? { backgroundColor: colors.accentSoft } : undefined}
      pressScale={0.99}
    >
      {content}
    </PressHighlight>
  );
}
