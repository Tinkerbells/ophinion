/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useId, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Modal,
  Text,
  View,
  findNodeHandle,
  type ModalProps,
} from 'react-native';

import { useLayout } from '../../../environment';
import { ThemeSurface } from '../../../theme';
import { AdaptiveModalSheetView } from './adaptive-modal-sheet-view';
import { useOverlayPresence } from './overlay-motion';
import type { AdaptiveModalSheetProps } from './types';

const ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape-left',
  'landscape-right',
];

/** Native host: one full-window modal per sheet, nested sheets own their own modal. */
export function AdaptiveModalSheet({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  dismissible = true,
  snapPoints,
  sidebar,
}: AdaptiveModalSheetProps) {
  const layout = useLayout();
  const titleId = useId();
  const titleRef = useRef<Text>(null);
  const [rendered, setRendered] = useState(open);
  const compact = layout.compact;
  const { shown } = useOverlayPresence({
    open,
    rendered,
    compact,
    onExited: () => setRendered(false),
  });

  useEffect(() => {
    if (open) setRendered(true);
  }, [open]);

  function handleShow() {
    const node = findNodeHandle(titleRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }

  if (!rendered) return null;

  return (
    <Modal
      visible={rendered}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={ORIENTATIONS}
      onRequestClose={() => {
        if (open && dismissible) onClose();
      }}
      onShow={handleShow}
    >
      <ThemeSurface className="flex-1">
        <View className="flex-1">
          <AdaptiveModalSheetView
            compact={compact}
            sidebar={sidebar}
            shown={shown}
            title={title}
            subtitle={subtitle}
            titleId={titleId}
            titleRef={titleRef}
            onClose={onClose}
            dismissible={dismissible}
            snapPoints={snapPoints}
            footer={footer}
            surfaceProps={{
              accessibilityViewIsModal: true,
              importantForAccessibility: 'yes',
              role: 'dialog',
              'aria-modal': true,
              'aria-labelledby': titleId,
            }}
          >
            {children}
          </AdaptiveModalSheetView>
        </View>
      </ThemeSurface>
    </Modal>
  );
}
