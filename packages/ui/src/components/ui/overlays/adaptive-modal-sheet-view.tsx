/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/adaptive-modal-sheet.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { InterfaceText as Text } from '../../../theme/fonts';
import { useMemo, type ReactNode, type Ref } from 'react';
import {
  ScrollView,
  StyleSheet,
  type Text as RNText,
  View,
  type GestureResponderHandlers,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import X from 'lucide-react-native/icons/x';
import type {
  CSSStyle,
  CSSTransitionDuration,
  CSSTransitionProperty,
} from 'react-native-reanimated';

import { useLayout, type LayoutInsets } from '../../../environment';
import { motion, useReducedMotion } from '../../../motion';
import { radii, spacing, typography, type Colors } from '../../../tokens';
import { useTheme } from '../../../theme';
import { useMessages } from '../../../messages';
import { IconButton } from '../controls/button';
import { DialogFadeOverlay } from './dialog-fade';
import { DismissBackdrop } from './dismiss-backdrop';
import {
  COMPACT_BACKDROP_OPACITY,
  DESKTOP_BACKDROP_OPACITY,
  DIALOG_FADE_MS,
  OVERLAY_EASE,
  OverlayAnimatedView,
} from './overlay-motion';
import { useSheetDrag, type SheetDragState } from './sheet-drag';

export const DESKTOP_CARD_MAX_WIDTH = 520;
export const DESKTOP_CARD_MAX_HEIGHT = '85%';
export const DEFAULT_SNAP_POINTS = ['65%', '90%'] as const;

const DESKTOP_PADDING = spacing[6];
const SHEET_RADIUS = radii.xl;
const DESKTOP_RADIUS = radii.lg;
const HANDLE_HEIGHT = 24;
const HANDLE_INDICATOR_WIDTH = 32;
const HANDLE_INDICATOR_HEIGHT = 4;
const CLOSE_ICON_SIZE = 20;

// React Native 0.86 supports userSelect at runtime; its generated ViewStyle here omits it.
const NO_SELECT_STYLE = { userSelect: 'none' } as unknown as ViewStyle;

const ABSOLUTE_FILL: CSSStyle<ViewStyle> = {
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

function snapHeightsFor(
  snapPoints: readonly string[] | undefined,
  availableHeight: number,
): number[] {
  const points = snapPoints && snapPoints.length > 0 ? snapPoints : DEFAULT_SNAP_POINTS;
  const heights = points
    .map((point) => {
      const match = /^(\d+(?:\.\d+)?)%$/.exec(point.trim());
      const percent = match ? Number(match[1]) : 100;
      const clamped = Math.min(100, Math.max(1, percent));
      return Math.max(1, Math.round((availableHeight * clamped) / 100));
    })
    .sort((a, b) => a - b);
  return [...heights];
}

function reducedOverlayDuration(compact: boolean) {
  return compact ? motion.micro : 0;
}

function compactTransitionProperty(reduced: boolean, dragging: boolean): CSSTransitionProperty {
  if (reduced || dragging) return 'opacity';
  return ['transform', 'height'];
}

function compactTransitionDuration(
  reduced: boolean,
  dragging: boolean,
  compactDuration: number,
): CSSTransitionDuration {
  if (reduced) return `${motion.micro}ms`;
  if (dragging) return '0ms';
  return `${compactDuration}ms`;
}

function compactTranslateY(
  shown: boolean,
  drag: SheetDragState | null,
  availableHeight: number,
): number {
  if (!shown) return availableHeight;
  return drag ? drag.translateY : 0;
}

function surfaceStyleFor(
  compact: boolean,
  drag: SheetDragState | null,
  restingHeight: number,
  colors: Colors,
): CSSStyle<ViewStyle> {
  if (compact) {
    return {
      width: '100%',
      height: drag ? drag.height : restingHeight,
      backgroundColor: colors.surface0,
      borderTopLeftRadius: SHEET_RADIUS,
      borderTopRightRadius: SHEET_RADIUS,
      overflow: 'hidden',
    };
  }
  return {
    width: '100%',
    maxWidth: DESKTOP_CARD_MAX_WIDTH,
    maxHeight: DESKTOP_CARD_MAX_HEIGHT,
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: colors.surface0,
    borderRadius: DESKTOP_RADIUS,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
  };
}

function motionStyleFor(
  compact: boolean,
  reduced: boolean,
  shown: boolean,
  drag: SheetDragState | null,
  availableHeight: number,
  compactDuration: number,
): CSSStyle<ViewStyle> | null {
  if (!compact) return null;
  const dragging = drag !== null;
  const translateY = reduced
    ? (drag?.translateY ?? 0)
    : compactTranslateY(shown, drag, availableHeight);
  return {
    opacity: reduced && !shown ? 0 : 1,
    ...(reduced && !drag ? {} : { transform: [{ translateY }] }),
    transitionProperty: compactTransitionProperty(reduced, dragging),
    transitionDuration: compactTransitionDuration(reduced, dragging, compactDuration),
    transitionTimingFunction: OVERLAY_EASE,
  };
}

function layerStyleFor(
  compact: boolean,
  keyboardInset: number,
  insets: LayoutInsets,
): CSSStyle<ViewStyle> {
  if (compact) {
    return { ...ABSOLUTE_FILL, justifyContent: 'flex-end', paddingBottom: keyboardInset };
  }
  return {
    ...ABSOLUTE_FILL,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: DESKTOP_PADDING + insets.top,
    paddingBottom: DESKTOP_PADDING + insets.bottom + keyboardInset,
    paddingLeft: DESKTOP_PADDING + insets.left,
    paddingRight: DESKTOP_PADDING + insets.right,
  };
}

interface SheetPaddings {
  bodyBottom: number;
  footerBottom: number;
}

function paddingsFor(
  compact: boolean,
  hasFooter: boolean,
  keyboardInset: number,
  insetsBottom: number,
): SheetPaddings {
  const bottomInset = compact && keyboardInset === 0 ? insetsBottom : 0;
  return {
    bodyBottom: hasFooter ? spacing[6] : spacing[6] + bottomInset,
    footerBottom: compact ? spacing[3] + bottomInset : spacing[3],
  };
}

function SheetHandle({
  panHandlers,
  indicatorColor,
}: {
  panHandlers: GestureResponderHandlers;
  indicatorColor: string;
}) {
  return (
    <View
      testID="sheet-handle"
      accessible={false}
      style={[
        {
          height: HANDLE_HEIGHT,
          alignItems: 'center',
          justifyContent: 'center',
        },
        NO_SELECT_STYLE,
      ]}
      {...panHandlers}
    >
      <View
        style={{
          width: HANDLE_INDICATOR_WIDTH,
          height: HANDLE_INDICATOR_HEIGHT,
          borderRadius: HANDLE_INDICATOR_HEIGHT,
          backgroundColor: indicatorColor,
          opacity: 0.55,
        }}
      />
    </View>
  );
}

interface SheetHeaderProps {
  title: string;
  subtitle?: string;
  titleId: string;
  titleRef?: Ref<RNText>;
  onClose: () => void;
  dismissible: boolean;
  panHandlers?: GestureResponderHandlers;
  colors: Colors;
}

function SheetHeader({
  title,
  subtitle,
  titleId,
  titleRef,
  onClose,
  dismissible,
  panHandlers,
  colors,
}: SheetHeaderProps) {
  const t = useMessages();
  return (
    <View
      style={[
        {
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        },
        NO_SELECT_STYLE,
      ]}
      {...panHandlers}
    >
      <View
        style={{
          minHeight: 64,
          paddingHorizontal: spacing[6],
          paddingVertical: spacing[4],
          flexDirection: 'row',
          alignItems: 'center',
          gap: spacing[2],
        }}
      >
        <View style={{ flex: 1, gap: spacing[1], minWidth: 0 }}>
          <Text
            ref={titleRef}
            id={titleId}
            role="heading"
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: typography.fontSize.label,
              lineHeight: typography.lineHeight.label,
              fontWeight: typography.fontWeight.medium,
            }}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text
              numberOfLines={1}
              style={{
                color: colors.foregroundMuted,
                fontSize: typography.fontSize.caption,
                lineHeight: typography.lineHeight.caption,
              }}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        {dismissible ? (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing[2],
              flexShrink: 0,
            }}
          >
            <IconButton
              label={t('close')}
              size="sm"
              onPress={onClose}
              icon={<X size={CLOSE_ICON_SIZE} color={colors.foregroundMuted} />}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function SheetFooter({
  footer,
  bottomPadding,
  colors,
}: {
  footer: ReactNode;
  bottomPadding: number;
  colors: Colors;
}) {
  return (
    <View
      style={{
        paddingHorizontal: spacing[6],
        paddingTop: spacing[3],
        paddingBottom: bottomPadding,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: spacing[2],
      }}
    >
      {footer}
    </View>
  );
}

export interface AdaptiveModalSheetViewProps {
  compact: boolean;
  shown: boolean;
  sidebar?: ReactNode;
  title: string;
  subtitle?: string;
  titleId: string;
  titleRef?: Ref<RNText>;
  onClose: () => void;
  dismissible: boolean;
  children: ReactNode;
  footer?: ReactNode;
  snapPoints?: readonly string[];
  /** Native dialog semantics; web already puts them on the top-layer <dialog>. */
  surfaceProps?: ViewProps;
  testID?: string;
}

/**
 * Shared 1:1 Paseo layout for desktop dialogs and compact sheets: header, scrollable body,
 * sticky footer, sheet handle and pan-to-dismiss drag. Hosts only provide the platform shell.
 */
export function AdaptiveModalSheetView({
  compact,
  shown,
  title,
  subtitle,
  titleId,
  titleRef,
  onClose,
  dismissible,
  children,
  footer,
  snapPoints,
  surfaceProps,
  sidebar,
  testID = 'adaptive-modal-sheet',
}: AdaptiveModalSheetViewProps) {
  const layout = useLayout();
  const colors = useTheme();
  const reduced = useReducedMotion();
  const { height, insets, keyboardInset } = layout;

  const availableHeight = Math.max(1, height - keyboardInset - insets.top);
  const snapHeights = useMemo(
    () => snapHeightsFor(snapPoints, availableHeight),
    [snapPoints, availableHeight],
  );
  const { drag, restingHeight, handlePanHandlers, headerPanHandlers } = useSheetDrag({
    shown,
    dismissible,
    snapHeights,
    onClose,
  });

  const compactDuration = motion.fast;
  const surfaceStyle = surfaceStyleFor(compact, drag, restingHeight, colors);
  const motionStyle = motionStyleFor(
    compact,
    reduced,
    shown,
    drag,
    availableHeight,
    compactDuration,
  );
  const layerStyle = layerStyleFor(compact, keyboardInset, insets);
  const paddings = paddingsFor(compact, footer != null, keyboardInset, insets.bottom);

  const duration = compact ? compactDuration : DIALOG_FADE_MS;
  const reducedDuration = reducedOverlayDuration(compact);
  const defaultOpacity = compact ? COMPACT_BACKDROP_OPACITY : DESKTOP_BACKDROP_OPACITY;
  return (
    <DialogFadeOverlay
      shown={shown}
      duration={reduced ? reducedDuration : duration}
      fadeLayer={!compact}
      backdropColor={colors.backdrop}
      backdropOpacity={sidebar ? 0.24 : defaultOpacity}
      style={StyleSheet.absoluteFill}
      layerStyle={layerStyle}
      testID={testID}
    >
      <DismissBackdrop
        onPress={() => {
          if (shown && dismissible) onClose();
        }}
      />
      <OverlayAnimatedView
        {...surfaceProps}
        testID={`${testID}-surface`}
        pointerEvents={shown ? 'auto' : 'none'}
        style={[
          surfaceStyle,
          motionStyle,
          !!sidebar && {
            maxWidth: 1024,
            height: '85%',
            maxHeight: 760,
            boxShadow: `0 12px 40px ${colors.backdrop}33`,
          },
        ]}
      >
        {sidebar ? (
          <View className="flex-1 flex-row">
            <ScrollView
              className="border-r border-border bg-sidebar"
              style={{ width: '24%', maxWidth: 216, minWidth: 196, flexGrow: 0 }}
              keyboardShouldPersistTaps="handled"
            >
              {sidebar}
            </ScrollView>
            <View className="min-w-0 flex-1">
              <SheetHeader
                title={title}
                titleId={titleId}
                titleRef={titleRef}
                onClose={onClose}
                dismissible={dismissible}
                colors={colors}
              />
              {children}
            </View>
          </View>
        ) : (
          <>
            {compact ? (
              <SheetHandle
                panHandlers={handlePanHandlers}
                indicatorColor={colors.foregroundMuted}
              />
            ) : null}
            <SheetHeader
              title={title}
              subtitle={subtitle}
              titleId={titleId}
              titleRef={titleRef}
              onClose={onClose}
              dismissible={dismissible}
              panHandlers={compact ? headerPanHandlers : undefined}
              colors={colors}
            />
            <ScrollView
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={!compact}
              style={compact ? { flex: 1, minHeight: 0 } : { flexShrink: 1, minHeight: 0 }}
              contentContainerStyle={{ flexGrow: 1 }}
            >
              <View
                style={{
                  flexGrow: 1,
                  padding: spacing[6],
                  paddingBottom: paddings.bodyBottom,
                  gap: spacing[4],
                }}
              >
                {children}
              </View>
            </ScrollView>
            {footer ? (
              <SheetFooter footer={footer} bottomPadding={paddings.footerBottom} colors={colors} />
            ) : null}
          </>
        )}
      </OverlayAnimatedView>
    </DialogFadeOverlay>
  );
}
