/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { Pressable, StyleSheet } from 'react-native';

/** The invisible layer behind a dialog that closes it when pressed outside the dialog. */
export function DismissBackdrop({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no"
      aria-hidden
      focusable={false}
      tabIndex={-1}
      style={StyleSheet.absoluteFill}
      onPress={onPress}
    />
  );
}
