/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Pressable, View, type ViewStyle } from 'react-native';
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
const FIXED_POSITION = 'fixed' as unknown as 'absolute';
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const OVERLAY_HOST: ViewStyle = {
  position: FIXED_POSITION,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  zIndex: 900,
  flexDirection: 'row',
};
const OVERLAY_SURFACE: ViewStyle = {
  maxWidth: '100%',
  height: '100%',
  zIndex: 1,
  boxShadow: '0 0 24px rgba(0, 0, 0, 0.18)',
};

function restoreFocus(opener: HTMLElement | null) {
  if (
    opener?.isConnected &&
    !opener.hasAttribute('disabled') &&
    opener.getAttribute('aria-disabled') !== 'true' &&
    opener.closest('dialog:not([open])') === null
  ) {
    opener.focus({ preventScroll: false });
    if (document.activeElement === opener) return;
  }
  for (const selector of ['[role="main"], main', 'h1, h2, [role="heading"]']) {
    const target = document.querySelector<HTMLElement>(selector);
    if (!target) continue;
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: false });
    if (document.activeElement === target) return;
  }
  document.body.focus({ preventScroll: false });
}

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.getAttribute('aria-hidden') !== 'true' &&
      element.closest('[inert]') === null &&
      element.getClientRects().length > 0,
  );
}

function handleTab(event: KeyboardEvent, surface: HTMLElement) {
  const items = focusables(surface);
  const [first, last] = [items[0], items.at(-1)];
  if (!first || !last) {
    event.preventDefault();
    surface.focus();
    return;
  }
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !surface.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !surface.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

function handleOverlayKeyDown(event: KeyboardEvent, surface: HTMLElement, onDismiss: () => void) {
  if (event.defaultPrevented || document.querySelector('dialog[open], #overlay-root > *')) return;
  if (event.key === 'Tab') {
    handleTab(event, surface);
    return;
  }
  if (event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  onDismiss();
}

function useOverlayFocus(
  overlay: boolean,
  surfaceRef: RefObject<View | null>,
  dismissRef: RefObject<() => void>,
) {
  useEffect(() => {
    if (!overlay) return undefined;
    const node: unknown = surfaceRef.current;
    if (!(node instanceof HTMLElement)) return undefined;
    const surface = node;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!surface.hasAttribute('tabindex')) surface.setAttribute('tabindex', '-1');
    (focusables(surface)[0] ?? surface).focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) =>
      handleOverlayKeyDown(event, surface, () => dismissRef.current());
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restoreFocus(opener);
    };
  }, [overlay, surfaceRef, dismissRef]);
}

function hostStyleFor(
  overlay: boolean,
  hidden: boolean,
  side: 'left' | 'right',
  width: number,
): ViewStyle {
  if (overlay) {
    return { ...OVERLAY_HOST, justifyContent: side === 'left' ? 'flex-start' : 'flex-end' };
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
  return overlay ? { ...border, ...OVERLAY_SURFACE, width } : { ...border, width: '100%', flex: 1 };
}

/** Web host: a persistent region that switches dock, drawer and hidden in place. */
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
  const previous = useRef(presentation);
  const surfaceRef = useRef<View>(null);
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
  useOverlayFocus(overlay, surfaceRef, dismissRef);
  useEffect(() => {
    const opener: unknown = openerRef.current;
    if (
      previous.current === 'docked' &&
      hidden &&
      opener instanceof HTMLElement &&
      !document.querySelector('[role="dialog"]')
    ) {
      restoreFocus(opener);
    }
    previous.current = presentation;
  }, [hidden, openerRef, presentation]);

  const hostProps = hidden
    ? {
        accessibilityElementsHidden: true,
        importantForAccessibility: 'no-hide-descendants' as const,
        'aria-hidden': true,
      }
    : { accessibilityElementsHidden: false, importantForAccessibility: 'auto' as const };
  const dialogProps = overlay
    ? { role: 'dialog' as const, 'aria-modal': true, 'aria-label': overlayTitle }
    : {};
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
    <View style={hostStyle} {...hostProps} {...(hidden ? { inert: true } : {})}>
      <Pressable
        style={overlay ? backdropStyle : { display: 'none' }}
        accessibilityElementsHidden
        importantForAccessibility="no"
        accessible={false}
        tabIndex={-1}
        aria-hidden
        onPress={() => dismissRef.current()}
      />
      <Animated.View
        ref={surfaceRef}
        style={[surfaceStyleFor(overlay, side, safeWidth, colors), surfaceMotion]}
        {...dialogProps}
      >
        <View
          style={{ display: overlay ? 'flex' : 'none' }}
          className="flex-row items-center gap-2 border-b border-border px-4 py-3"
          {...headerProps}
        >
          <View className="min-w-0 flex-1">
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
