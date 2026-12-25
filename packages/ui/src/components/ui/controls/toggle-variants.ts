/*
 * Copyright (c) 2025 Founded Labs.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from React Native Reusables (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/checkbox.tsx and switch.tsx.
 * Check sequencing and switch travel feedback follow transitions.dev
 * (https://transitions.dev) checkbox and toggle recipes.
 * React Native Reusables portions: MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { cva } from 'class-variance-authority';
import type { ViewStyle } from 'react-native';
import { cubicBezier, type CSSTransitionProperty, type CSSStyle } from 'react-native-reanimated';

import { motion } from '../../../motion';
import { metrics, radii, spacing, type Colors } from '../../../tokens';

export const checkboxMetrics = {
  boxSize: metrics.iconSize.md,
  checkSize: 14,
  pressedScale: 0.94,
} as const;

export const switchMetrics = {
  trackWidth: 50,
  trackHeight: 30,
  thumbSize: metrics.iconSize.md,
  pressedScale: 0.97,
  travel: 50 - metrics.borderWidth * 2 - spacing[1] * 2 - metrics.iconSize.md,
} as const;

export const toggleLabelTextVariants = cva('text-label font-medium text-foreground');
export const toggleDescriptionTextVariants = cva('text-caption text-foregroundMuted');

const EASE = cubicBezier(motion.ease[0], motion.ease[1], motion.ease[2], motion.ease[3]);

function cssTransition(
  property: CSSTransitionProperty<ViewStyle>,
  duration: number | number[],
  reduced: boolean,
  delay: number | number[] = 0,
): CSSStyle<ViewStyle> {
  if (reduced) return { transitionProperty: 'none', transitionDuration: 0 };
  return {
    transitionProperty: property,
    transitionDuration: duration,
    transitionTimingFunction: EASE,
    transitionDelay: delay,
  };
}

export function checkboxBoxStyle(
  colors: Colors,
  state: { readonly checked: boolean; readonly pressed: boolean; readonly reduced: boolean },
): CSSStyle<ViewStyle> {
  return {
    width: checkboxMetrics.boxSize,
    height: checkboxMetrics.boxSize,
    borderRadius: radii.sm,
    borderWidth: metrics.borderWidth,
    alignItems: 'center',
    justifyContent: 'center',
    borderColor: state.checked ? colors.accent : colors.borderControl,
    backgroundColor: state.checked ? colors.accent : colors.surface1,
    transform: [{ scale: state.pressed && !state.reduced ? checkboxMetrics.pressedScale : 1 }],
    ...cssTransition(
      ['backgroundColor', 'borderColor', 'transform'],
      [motion.quick, motion.quick, motion.micro],
      state.reduced,
    ),
  };
}

export function checkboxCheckStyle(state: {
  readonly checked: boolean;
  readonly reduced: boolean;
}): CSSStyle<ViewStyle> {
  return {
    opacity: state.checked ? 1 : 0,
    transform: [{ scale: state.checked ? 1 : 0.7 }],
    ...cssTransition(
      ['opacity', 'transform'],
      state.checked ? motion.medium : motion.quick,
      state.reduced,
      state.checked ? motion.micro : 0,
    ),
  };
}

export function switchTrackStyle(
  colors: Colors,
  state: {
    readonly checked: boolean;
    readonly pressed: boolean;
    readonly reduced: boolean;
  },
): CSSStyle<ViewStyle> {
  return {
    width: switchMetrics.trackWidth,
    height: switchMetrics.trackHeight,
    borderRadius: switchMetrics.trackHeight / 2,
    borderWidth: metrics.borderWidth,
    padding: spacing[1],
    flexDirection: 'row',
    alignItems: 'center',
    borderColor: state.checked ? colors.accent : colors.borderControl,
    backgroundColor: state.checked ? colors.accent : colors.surface2,
    transform: [{ scale: state.pressed && !state.reduced ? switchMetrics.pressedScale : 1 }],
    ...cssTransition(
      ['backgroundColor', 'borderColor', 'transform'],
      [motion.quick, motion.quick, motion.micro],
      state.reduced,
    ),
  };
}

export function switchThumbStyle(
  colors: Colors,
  state: { readonly checked: boolean; readonly reduced: boolean },
): CSSStyle<ViewStyle> {
  return {
    width: switchMetrics.thumbSize,
    height: switchMetrics.thumbSize,
    borderRadius: switchMetrics.thumbSize / 2,
    backgroundColor: state.checked ? colors.onAccent : colors.foreground,
    transform: [{ translateX: state.checked ? switchMetrics.travel : 0 }],
    ...cssTransition(['transform', 'backgroundColor'], [motion.fast, motion.quick], state.reduced),
  };
}
