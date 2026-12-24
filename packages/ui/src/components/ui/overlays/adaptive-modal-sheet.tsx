/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useId, useRef } from 'react';
import {
  AccessibilityInfo,
  Modal,
  Pressable,
  Text,
  View,
  findNodeHandle,
  type ModalProps,
} from 'react-native';

import { useLayout } from '../../../environment';
import { spacing } from '../../../tokens';
import { ThemeSurface, useTheme } from '../../../theme';
import { AdaptiveModalSheetContent } from './sheet-content';
import type { AdaptiveModalSheetProps } from './types';

const ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape-left',
  'landscape-right',
];

const BACKDROP_OPACITY = 0.55;

/** Native host: one full-window modal per sheet, nested sheets own their own modal. */
export function AdaptiveModalSheet({
  open,
  title,
  onClose,
  children,
  footer,
}: AdaptiveModalSheetProps) {
  const layout = useLayout();
  const colors = useTheme();
  const titleId = useId();
  const titleRef = useRef<Text>(null);
  const { compact, insets, keyboardInset, height } = layout;

  // keyboardInset is already net of the bottom inset; sum them once for total clearance.
  const bottomClearance = insets.bottom + keyboardInset;
  const topPadding = insets.top + spacing[4];
  const containerPadding = compact
    ? {
        paddingTop: topPadding,
        paddingBottom: keyboardInset,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }
    : {
        paddingTop: topPadding,
        paddingBottom: bottomClearance + spacing[4],
        paddingLeft: insets.left + spacing[4],
        paddingRight: insets.right + spacing[4],
      };
  const maxHeight = Math.max(
    0,
    height - containerPadding.paddingTop - containerPadding.paddingBottom,
  );

  function handleShow() {
    const node = findNodeHandle(titleRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }

  return (
    <Modal
      visible={open}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={ORIENTATIONS}
      onRequestClose={onClose}
      onShow={handleShow}
    >
      <ThemeSurface className="flex-1">
        <View className="flex-1">
          <Pressable
            accessibilityElementsHidden
            importantForAccessibility="no"
            onPress={onClose}
            className="absolute inset-0"
            style={{ backgroundColor: colors.backdrop, opacity: BACKDROP_OPACITY }}
          />
          <View
            pointerEvents="box-none"
            className={compact ? 'flex-1 justify-end' : 'flex-1 items-center justify-center'}
            style={containerPadding}
          >
            <AdaptiveModalSheetContent
              compact={compact}
              title={title}
              titleId={titleId}
              titleRef={titleRef}
              onClose={onClose}
              footer={footer}
              maxHeight={maxHeight}
              bottomInset={compact ? insets.bottom : 0}
              dialogAccessibilityProps={{
                accessibilityViewIsModal: true,
                importantForAccessibility: 'yes',
                role: 'dialog',
                'aria-modal': true,
                'aria-labelledby': titleId,
              }}
            >
              {children}
            </AdaptiveModalSheetContent>
          </View>
        </View>
      </ThemeSurface>
    </Modal>
  );
}
