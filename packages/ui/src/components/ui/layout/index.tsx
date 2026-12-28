/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import { InterfaceText as NativeText } from '../../../theme/fonts';
import { ScrollView, View, type TextStyle, type ViewStyle } from 'react-native';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics, spacing, typography } from '../../../tokens';
import { Button } from '../controls/button';
import { focusOnMount } from './focus-on-mount';

type SpacingKey = keyof typeof spacing;
export type TextVariant =
  'pageTitle' | 'sectionTitle' | 'title' | 'body' | 'caption' | 'label' | 'large';

const GAP_CLASSES: Record<SpacingKey, string> = {
  0: 'gap-0',
  1: 'gap-1',
  2: 'gap-2',
  3: 'gap-3',
  4: 'gap-4',
  5: 'gap-5',
  6: 'gap-6',
  8: 'gap-8',
  10: 'gap-10',
  12: 'gap-12',
  16: 'gap-16',
  20: 'gap-20',
  24: 'gap-24',
};

type TextSize = keyof typeof typography.fontSize;

function textStyle(size: TextSize, weight: keyof typeof typography.fontWeight): TextStyle {
  return {
    fontFamily: typography.fontFamily.sans,
    fontSize: typography.fontSize[size],
    lineHeight: typography.lineHeight[size],
    fontWeight: typography.fontWeight[weight],
  };
}

const TEXT_VARIANT_STYLES: Record<TextVariant, TextStyle> = {
  pageTitle: textStyle('pageTitle', 'semibold'),
  sectionTitle: textStyle('body', 'semibold'),
  title: textStyle('title', 'semibold'),
  large: textStyle('bodyLarge', 'medium'),
  body: textStyle('body', 'regular'),
  caption: textStyle('caption', 'regular'),
  label: textStyle('label', 'medium'),
};

const RAIL_STYLE: ViewStyle = { width: 220 };
const CONTENT_COLUMN: ViewStyle = { width: '100%', maxWidth: 720, alignSelf: 'center' };
const DETAIL_CONTENT_STYLE: ViewStyle = { ...CONTENT_COLUMN, padding: spacing[8] };
const WIDE_LIST_PADDING: ViewStyle = {
  paddingHorizontal: spacing[4],
  paddingVertical: spacing[6],
};
const COMPACT_PADDING: ViewStyle = { padding: spacing[5] };
const BACK_ROW_STYLE: ViewStyle = { paddingBottom: spacing[4] };

export interface ScreenProps {
  children: ReactNode;
}

/** Full-height surface that applies safe-area insets and keyboard overlap once. */
export function Screen({ children }: ScreenProps) {
  const { insets, keyboardInset } = useLayout();
  const bottom = insets.bottom + keyboardInset;
  return (
    <View
      role="main"
      className="flex-1 bg-surface0"
      style={{
        paddingTop: insets.top,
        paddingBottom: bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {children}
    </View>
  );
}

export interface StackProps {
  gap?: SpacingKey;
  fill?: boolean;
  children: ReactNode;
}

export function Stack({ gap = 3, fill = false, children }: StackProps) {
  return (
    <View className={['flex-col', GAP_CLASSES[gap], fill ? 'flex-1' : ''].join(' ').trim()}>
      {children}
    </View>
  );
}

const PADDING_CLASSES: Record<SpacingKey, string> = {
  0: 'p-0',
  1: 'p-1',
  2: 'p-2',
  3: 'p-3',
  4: 'p-4',
  5: 'p-5',
  6: 'p-6',
  8: 'p-8',
  10: 'p-10',
  12: 'p-12',
  16: 'p-16',
  20: 'p-20',
  24: 'p-24',
};

export interface PaneProps {
  padding?: SpacingKey;
  scroll?: boolean;
  fill?: boolean;
  children: ReactNode;
}

/** Plain content region for shell destinations that need padding without a second landmark. */
export function Pane({ padding = 5, fill = true, scroll = false, children }: PaneProps) {
  if (scroll) {
    return (
      <ScrollView className={fill ? 'flex-1' : ''} keyboardShouldPersistTaps="handled">
        <View className={PADDING_CLASSES[padding]} style={CONTENT_COLUMN}>
          {children}
        </View>
      </ScrollView>
    );
  }
  return (
    <View className={['flex-col', PADDING_CLASSES[padding], fill ? 'flex-1' : ''].join(' ').trim()}>
      {children}
    </View>
  );
}

export interface InlineProps {
  gap?: SpacingKey;
  children: ReactNode;
}

export function Inline({ gap = 2, children }: InlineProps) {
  return (
    <View className={['flex-row flex-wrap items-center', GAP_CLASSES[gap]].join(' ')}>
      {children}
    </View>
  );
}

export function SettingsGroup({ children }: ScreenProps) {
  const { compact } = useLayout();
  return (
    <View
      className={`gap-3 rounded-lg border border-border bg-surface0 ${compact ? 'p-3' : 'p-4'}`}
    >
      {children}
    </View>
  );
}

export interface SectionProps {
  title: string;
  children: ReactNode;
  trailing?: ReactNode;
}

export function Section({ title, children, trailing }: SectionProps) {
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text variant="label" muted>
          {title}
        </Text>
        {trailing ? (
          <View className="min-w-0 shrink flex-row items-center gap-2">{trailing}</View>
        ) : null}
      </View>
      {children}
    </View>
  );
}

export interface TextProps {
  children: ReactNode;
  focusOnMount?: boolean;
  ink?: string;
  variant?: TextVariant;
  muted?: boolean;
  numberOfLines?: number;
  /** Constrains body copy to the reading measure declared in tokens. */
  measure?: boolean;
}

function measureStyle(variant: TextVariant): TextStyle {
  const fontSize = TEXT_VARIANT_STYLES[variant].fontSize ?? typography.fontSize.body;
  return { maxWidth: Math.round(fontSize * typography.measure * 0.53) };
}

export function Text({
  children,
  variant = 'body',
  muted = false,
  numberOfLines,
  measure = false,
  focusOnMount: focus = false,
  ink,
}: TextProps) {
  return (
    <NativeText
      ref={focus ? focusOnMount : undefined}
      accessible={focus || undefined}
      numberOfLines={numberOfLines}
      role={
        variant === 'title' || variant === 'pageTitle' || variant === 'sectionTitle'
          ? 'heading'
          : undefined
      }
      className={[muted ? 'text-foregroundMuted' : 'text-foreground', 'min-w-0 break-words'].join(
        ' ',
      )}
      style={[
        TEXT_VARIANT_STYLES[variant],
        measure && measureStyle(variant),
        ink ? { color: ink } : null,
      ]}
    >
      {children}
    </NativeText>
  );
}

export interface ListDetailProps {
  list: ReactNode;
  detail: ReactNode;
  showDetail: boolean;
  onBack: () => void;
}

export function ListDetail({ list, detail, showDetail, onBack }: ListDetailProps) {
  const { compact } = useLayout();
  const colors = useTheme();

  if (compact) {
    if (!showDetail) {
      return (
        <View className="flex-1">
          <ScrollView className="flex-1">
            <View style={COMPACT_PADDING}>{list}</View>
          </ScrollView>
        </View>
      );
    }
    return (
      <View className="flex-1" style={COMPACT_PADDING}>
        <View style={BACK_ROW_STYLE}>
          <Button
            variant="quiet"
            size="sm"
            onPress={onBack}
            icon={<ArrowLeft size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
          >
            Back
          </Button>
        </View>
        <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
          <View>{detail}</View>
        </ScrollView>
      </View>
    );
  }

  return (
    <View className="flex-1 flex-row">
      <View className="border-r border-border" style={RAIL_STYLE}>
        <ScrollView className="flex-1">
          <View style={WIDE_LIST_PADDING}>{list}</View>
        </ScrollView>
      </View>
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        <View style={DETAIL_CONTENT_STYLE}>{detail}</View>
      </ScrollView>
    </View>
  );
}
