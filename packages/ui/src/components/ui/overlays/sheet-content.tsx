/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode, Ref } from 'react';
import { ScrollView, Text, View, type ViewProps } from 'react-native';
import X from 'lucide-react-native/icons/x';

import { spacing } from '../../../tokens';
import { useTheme } from '../../../theme';
import { IconButton } from '../controls/button';

const MAX_WIDTH = 540;
const ICON_SIZE = 20;

export interface AdaptiveModalSheetContentProps {
  compact: boolean;
  title: string;
  titleId: string;
  titleRef?: Ref<Text>;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  maxHeight: number;
  bottomInset: number;
  dialogAccessibilityProps?: ViewProps;
}

/** Shared dialog and bottom-sheet surface: title row, scrollable body and reachable footer. */
export function AdaptiveModalSheetContent({
  compact,
  title,
  titleId,
  titleRef,
  onClose,
  children,
  footer,
  maxHeight,
  bottomInset,
  dialogAccessibilityProps,
}: AdaptiveModalSheetContentProps) {
  const colors = useTheme();
  const cardClassName = compact
    ? 'w-full overflow-hidden rounded-t-xl border border-border bg-surface1'
    : 'w-full overflow-hidden rounded-xl border border-border bg-surface1';
  const bodyBottom = footer ? spacing[4] : Math.max(spacing[4], bottomInset);
  const footerBottom = Math.max(spacing[3], bottomInset);

  return (
    <View
      {...dialogAccessibilityProps}
      className={cardClassName}
      style={{ maxWidth: compact ? undefined : MAX_WIDTH, maxHeight }}
    >
      <View className="flex-row items-center gap-2 border-b border-border px-6 py-4">
        <Text
          ref={titleRef}
          id={titleId}
          role="heading"
          className="min-w-0 flex-1 text-large font-semibold text-foreground"
        >
          {title}
        </Text>
        <IconButton
          label="Close"
          size="sm"
          onPress={onClose}
          icon={<X size={ICON_SIZE} color={colors.foregroundMuted} />}
        />
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 1 }}>
        <View className="gap-4 px-6 py-4" style={{ paddingBottom: bodyBottom }}>
          {children}
        </View>
      </ScrollView>
      {footer ? (
        <View
          className="flex-row flex-wrap items-center justify-end gap-2 border-t border-border px-6 py-3"
          style={{ paddingBottom: footerBottom }}
        >
          {footer}
        </View>
      ) : null}
    </View>
  );
}
