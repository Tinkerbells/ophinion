/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  Pressable,
  View,
  findNodeHandle,
  type ViewStyle,
} from 'react-native';
import X from 'lucide-react-native/icons/x';

import Animated from 'react-native-reanimated';
import { useSurfaceMotion } from './surface-motion';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, type Colors } from '../../../tokens';
import { IconButton } from '../controls';
import { Text } from '../layout';
import type { ShellRegionPresentation } from './layout';

export interface RegionSlotProps {
  presentation: ShellRegionPresentation;
  openerRef: RefObject<View | null>;
  side: 'left' | 'right';
  width: number;
  overlayTitle: string;
  onDismiss: () => void;
  children: ReactNode;
}

const BACKDROP_OPACITY = 0.55;

function useNativeOverlay(
  overlay: boolean,
  titleRef: RefObject<View | null>,
  openerRef: RefObject<View | null>,
  dismissRef: RefObject<() => void>,
) {
  useEffect(() => {
    if (!overlay) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      dismissRef.current();
      return true;
    });
    const frame = requestAnimationFrame(() => {
      const node = findNodeHandle(titleRef.current);
      if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
    });
    return () => {
      cancelAnimationFrame(frame);
      subscription.remove();
      const opener = findNodeHandle(openerRef.current);
      if (opener !== null) AccessibilityInfo.setAccessibilityFocus(opener);
    };
  }, [overlay, titleRef, openerRef, dismissRef]);
}

function hostStyleFor(
  overlay: boolean,
  hidden: boolean,
  side: 'left' | 'right',
  width: number,
): ViewStyle {
  if (overlay) {
    return {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      zIndex: 10,
      flexDirection: 'row',
      justifyContent: side === 'left' ? 'flex-start' : 'flex-end',
    };
  }
  if (hidden) return { display: 'none' };
  return { width, flexShrink: 0, alignSelf: 'stretch' };
}

function surfaceStyleFor(
  overlay: boolean,
  side: 'left' | 'right',
  width: number,
  colors: Colors,
): ViewStyle {
  const border: ViewStyle = {
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderLeftWidth: side === 'right' ? metrics.borderWidth : 0,
    borderRightWidth: side === 'left' ? metrics.borderWidth : 0,
  };
  if (overlay) {
    return { ...border, width, maxWidth: '100%', height: '100%', zIndex: 1, elevation: 8 };
  }
  return { ...border, width: '100%', flex: 1 };
}

/** Native host: persistent region with in-place dock, drawer and hidden presentations. */
export function RegionSlot({
  presentation,
  openerRef,
  side,
  width,
  overlayTitle,
  onDismiss,
  children,
}: RegionSlotProps) {
  const t = useMessages();
  const colors = useTheme();
  const titleRef = useRef<View>(null);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  const overlay = presentation === 'overlay';
  const hidden = presentation === 'hidden';
  const { present, style: surfaceMotion } = useSurfaceMotion(!hidden, side);
  const hostStyle: ViewStyle =
    hidden && present
      ? {
          position: 'absolute',
          top: 0,
          bottom: 0,
          [side]: 0,
          width,
          zIndex: 10,
          pointerEvents: 'none',
        }
      : hostStyleFor(overlay, hidden, side, width);
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  useNativeOverlay(overlay, titleRef, openerRef, dismissRef);

  let pointerEvents: 'box-none' | 'none' | 'auto';
  if (overlay) pointerEvents = 'box-none';
  else if (hidden) pointerEvents = 'none';
  else pointerEvents = 'auto';

  const hostProps = hidden
    ? {
        accessibilityElementsHidden: true,
        importantForAccessibility: 'no-hide-descendants' as const,
        'aria-hidden': true,
      }
    : { accessibilityElementsHidden: false, importantForAccessibility: 'auto' as const };
  const surfaceProps = overlay
    ? {
        role: 'dialog' as const,
        'aria-modal': true,
        'aria-label': overlayTitle,
        accessibilityViewIsModal: true,
        importantForAccessibility: 'yes' as const,
      }
    : { accessibilityViewIsModal: false, importantForAccessibility: 'auto' as const };
  const backdropStyle: ViewStyle = {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.backdrop,
    opacity: BACKDROP_OPACITY,
  };
  const headerProps = overlay
    ? { accessibilityElementsHidden: false, importantForAccessibility: 'auto' as const }
    : {
        accessibilityElementsHidden: true,
        importantForAccessibility: 'no-hide-descendants' as const,
        'aria-hidden': true,
      };

  return (
    <View style={hostStyle} pointerEvents={pointerEvents} {...hostProps}>
      <Pressable
        style={overlay ? backdropStyle : [backdropStyle, { display: 'none' }]}
        pointerEvents={overlay ? 'auto' : 'none'}
        accessibilityElementsHidden
        importantForAccessibility="no"
        accessible={false}
        onPress={() => dismissRef.current()}
      />
      <Animated.View
        style={[surfaceStyleFor(overlay, side, safeWidth, colors), surfaceMotion]}
        {...surfaceProps}
      >
        <View
          style={{ display: overlay ? 'flex' : 'none' }}
          className="flex-row items-center gap-2 border-b border-border px-4 py-3"
          {...headerProps}
        >
          <View
            ref={titleRef}
            accessible
            accessibilityRole="header"
            accessibilityLabel={overlayTitle}
            className="min-w-0 flex-1"
          >
            <Text variant="large">{overlayTitle}</Text>
          </View>
          <IconButton
            label={t('closeOverlay', { title: overlayTitle })}
            size="sm"
            onPress={() => dismissRef.current()}
            icon={<X size={metrics.iconSize.md} color={colors.foregroundMuted} />}
          />
        </View>
        <View style={{ flex: 1, minHeight: 0 }}>{children}</View>
      </Animated.View>
    </View>
  );
}
