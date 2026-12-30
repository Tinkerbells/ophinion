/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as NativeText } from '../../../theme/fonts';
import type { ReactNode } from 'react';
import { ActivityIndicator, View, type TextStyle } from 'react-native';

import { useReducedMotion } from '../../../motion';
import { useTheme } from '../../../theme';
import { typography, type Colors } from '../../../tokens';
import { useLocalizeText } from '../../../messages';

function textStyle(
  size: keyof typeof typography.fontSize,
  weight: keyof typeof typography.fontWeight,
): TextStyle {
  return {
    fontFamily: typography.fontFamily.sans,
    fontSize: typography.fontSize[size],
    lineHeight: typography.lineHeight[size],
    fontWeight: typography.fontWeight[weight],
  };
}

const ALERT_TITLE_STYLE = textStyle('body', 'semibold');
const ALERT_MESSAGE_STYLE = textStyle('body', 'regular');
const BADGE_LABEL_STYLE = textStyle('caption', 'medium');
const LOADING_LABEL_STYLE = textStyle('body', 'regular');
const EMPTY_TITLE_STYLE: TextStyle = {
  ...textStyle('bodyLarge', 'semibold'),
  textAlign: 'center',
  width: '100%',
  maxWidth: 420,
};
const EMPTY_MESSAGE_STYLE: TextStyle = {
  ...textStyle('body', 'regular'),
  textAlign: 'center',
  width: '100%',
  maxWidth: 420,
};

export interface AlertProps {
  title: string;
  message: string;
}

export function Alert({ title, message }: AlertProps) {
  const colors = useTheme();
  const localize = useLocalizeText();
  return (
    <View
      accessibilityRole="alert"
      className="gap-1 rounded-lg border border-border bg-surface1 p-4"
    >
      <NativeText style={[ALERT_TITLE_STYLE, { color: colors.foreground }]}>
        {localize(title)}
      </NativeText>
      <NativeText style={[ALERT_MESSAGE_STYLE, { color: colors.foregroundMuted }]}>
        {localize(message)}
      </NativeText>
    </View>
  );
}

export type StatusBadgeTone = 'success' | 'warning' | 'danger';
type BadgeTone = StatusBadgeTone | 'neutral';

const BADGE_TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'border-border bg-surface2',
  success: 'border-statusSuccess bg-surface1',
  warning: 'border-statusWarning bg-surface1',
  danger: 'border-statusDanger bg-surface1',
};

const BADGE_TONE_COLORS: Record<BadgeTone, keyof Colors> = {
  neutral: 'foregroundMuted',
  success: 'statusSuccess',
  warning: 'statusWarning',
  danger: 'statusDanger',
};

export interface StatusBadgeProps {
  label: string;
  tone?: StatusBadgeTone;
  testID?: string;
}

export function StatusBadge({ label, tone, testID }: StatusBadgeProps) {
  const colors = useTheme();
  const localize = useLocalizeText();
  const resolved = tone ?? 'neutral';
  return (
    <View
      testID={testID}
      className={[
        'flex-row items-center rounded-sm border px-2 py-1',
        BADGE_TONE_CLASSES[resolved],
      ].join(' ')}
    >
      <NativeText style={[BADGE_LABEL_STYLE, { color: colors[BADGE_TONE_COLORS[resolved]] }]}>
        {localize(label)}
      </NativeText>
    </View>
  );
}

export interface LoadingStateProps {
  label: string;
}

export function LoadingState({ label }: LoadingStateProps) {
  const colors = useTheme();
  const reduced = useReducedMotion();
  const localize = useLocalizeText();
  const localized = localize(label);
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={localized}
      accessibilityState={{ busy: true }}
      aria-busy
      accessibilityLiveRegion="polite"
      className="flex-1 items-center justify-center gap-3 p-6"
    >
      {!reduced && <ActivityIndicator size="small" color={colors.accent} />}
      <NativeText style={[LOADING_LABEL_STYLE, { color: colors.foregroundMuted }]}>
        {localized}
      </NativeText>
    </View>
  );
}

export interface EmptyStateProps {
  title: string;
  message: string;
  /** Optional direct actions shown under the empty-state copy. */
  action?: ReactNode;
}

export function EmptyState({ title, message, action }: EmptyStateProps) {
  const colors = useTheme();
  const localize = useLocalizeText();
  return (
    <View className="flex-1 items-center justify-center gap-2 p-6">
      <NativeText style={[EMPTY_TITLE_STYLE, { color: colors.foreground }]}>
        {localize(title)}
      </NativeText>
      <NativeText style={[EMPTY_MESSAGE_STYLE, { color: colors.foregroundMuted }]}>
        {localize(message)}
      </NativeText>
      {action ? <View className="w-full items-center gap-2 pt-2">{action}</View> : null}
    </View>
  );
}
