/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/dialog-fade and desktop DialogFadeOverlay.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import type { CSSStyle } from 'react-native-reanimated';

import { OverlayAnimatedView } from './overlay-motion';

export { DIALOG_FADE_MS } from './overlay-motion';

export interface DialogFadeOverlayProps {
  shown: boolean;
  /** Fade clock. The desktop dialog uses 160 ms opacity only. */
  duration: number;
  /** Desktop fades its layer with its dim; the compact sheet slides its own surface. */
  fadeLayer: boolean;
  backdropColor: string;
  backdropOpacity: number;
  /** Root overlay (absolute fill). */
  style?: StyleProp<ViewStyle>;
  /** The layer that holds the backdrop press target and the dialog card/panel. */
  layerStyle?: StyleProp<CSSStyle<ViewStyle>>;
  testID?: string;
  children: ReactNode;
}

const BACKDROP_FILL = StyleSheet.absoluteFill;

/** Paseo's dialog fade: the dim fades and, on desktop, the dialog layer fades with it. */
export function DialogFadeOverlay({
  shown,
  duration,
  fadeLayer,
  backdropColor,
  backdropOpacity,
  style,
  layerStyle,
  testID,
  children,
}: DialogFadeOverlayProps) {
  const fadeStyle: CSSStyle<ViewStyle> = {
    transitionProperty: 'opacity',
    transitionDuration: `${duration}ms`,
    transitionTimingFunction: 'ease',
  };
  const layerFadeStyle: CSSStyle<ViewStyle> = {
    opacity: shown ? 1 : 0,
    ...fadeStyle,
  };

  return (
    <View style={style} testID={testID}>
      <OverlayAnimatedView
        pointerEvents="none"
        testID={testID ? `${testID}-backdrop` : undefined}
        style={[
          BACKDROP_FILL,
          { backgroundColor: backdropColor, opacity: shown ? backdropOpacity : 0 },
          fadeStyle,
        ]}
      />
      <OverlayAnimatedView
        testID={testID ? `${testID}-layer` : undefined}
        style={[StyleSheet.absoluteFill, layerStyle, fadeLayer ? layerFadeStyle : null]}
      >
        {children}
      </OverlayAnimatedView>
    </View>
  );
}
