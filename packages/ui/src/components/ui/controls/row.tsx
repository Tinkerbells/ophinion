/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import Check from 'lucide-react-native/icons/check';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, typography } from '../../../tokens';
import { PressHighlight } from './button';

export interface PressRowProps {
  label: string;
  onPress: () => void;
  selected?: boolean;
  wrap?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  testID?: string;
}

export function PressRow({
  label,
  onPress,
  selected = false,
  wrap = false,
  disabled = false,
  icon,
  testID,
}: PressRowProps) {
  const colors = useTheme();
  const { controlHeight } = useLayout();

  return (
    <PressHighlight
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      accessibilityCurrent={selected ? 'true' : undefined}
      testID={testID}
      className={[
        'flex-row items-center gap-3 border-b border-border px-3',
        selected ? 'bg-accentSoft' : 'bg-transparent',
      ].join(' ')}
      style={{ minHeight: controlHeight }}
    >
      {icon ? (
        <View accessible={false} className="items-center justify-center">
          {icon}
        </View>
      ) : null}
      <Text numberOfLines={wrap ? undefined : 1} className={pressRowTextVariants({ selected })}>
        {label}
      </Text>
      {selected ? (
        <View accessible={false} className="items-center justify-center">
          <Check size={metrics.iconSize.sm} color={colors.accent} />
        </View>
      ) : null}
    </PressHighlight>
  );
}
