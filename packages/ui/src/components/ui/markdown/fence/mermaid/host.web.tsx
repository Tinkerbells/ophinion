/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/host.web.tsx
 * Modifications: simplified Ophinion web host using shared tokens, the sandboxed iframe
 * runtime, streaming last-valid diagram retention and code fallback; no Paseo zoom viewer.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, useMemo, useState } from 'react';
import { ScrollView, View, type LayoutChangeEvent, type ViewStyle } from 'react-native';

import { useTheme, useThemeScheme } from '../../../../../theme';
import { HighlightedCodeBlock } from '../../highlighted-code-block';
import { fenceSourceAttributes } from '../drawing';
import { MermaidIframeRuntime, type MermaidRenderedMessage } from './iframe-runtime.web';
import type { MarkdownFenceRendererProps } from './types';
import { useMermaidRenderModel } from './use-render-model';

const MEASURING_HEIGHT = 240;
const MAX_PREVIEW_HEIGHT = 480;
const hostStyle: ViewStyle = { position: 'relative' };
const measuringStyle: ViewStyle = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  height: MEASURING_HEIGHT,
  opacity: 0,
  pointerEvents: 'none',
};
const diagramFrameStyle = { display: 'contents' } as const;

export function MermaidFenceHost({ code, phase }: MarkdownFenceRendererProps) {
  const colors = useTheme();
  const colorScheme = useThemeScheme();
  const { state, request, rendered, renderFailed } = useMermaidRenderModel({
    source: code,
    phase,
    colorScheme,
  });
  const [hasRuntimeContent, setHasRuntimeContent] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setContainerWidth(event.nativeEvent.layout.width);
  }, []);
  const handleRendered = useCallback(
    (message: MermaidRenderedMessage) => {
      setHasRuntimeContent(true);
      rendered({
        revision: message.revision,
        source: message.source,
        colorScheme: message.colorScheme,
        dimensions: { height: message.height, width: message.width },
      });
    },
    [rendered],
  );
  const visible = state.visible;
  const diagramVisible = visible !== null && hasRuntimeContent;
  const boxHeight = Math.min(Math.max(visible?.height ?? MEASURING_HEIGHT, 1), MAX_PREVIEW_HEIGHT);
  const boxWidth = Math.max(visible?.width ?? 1, 1);
  const frameAttrs = useMemo(
    () =>
      diagramVisible && visible
        ? fenceSourceAttributes({ code: visible.source, language: 'mermaid' })
        : undefined,
    [diagramVisible, visible],
  );

  return (
    <View onLayout={handleLayout} style={hostStyle}>
      {!diagramVisible ? <HighlightedCodeBlock code={code} language="mermaid" /> : null}
      <div style={diagramVisible ? diagramFrameStyle : undefined} {...frameAttrs}>
        <ScrollView
          horizontal={diagramVisible}
          style={diagramVisible ? { width: '100%' } : measuringStyle}
          contentContainerStyle={diagramVisible ? undefined : { width: '100%' }}
        >
          <View
            style={
              diagramVisible
                ? {
                    width: boxWidth,
                    height: boxHeight,
                    overflow: 'hidden',
                    backgroundColor: colors.surface1,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                  }
                : { width: '100%', height: MEASURING_HEIGHT }
            }
          >
            <MermaidIframeRuntime
              request={containerWidth > 0 ? request : null}
              onRendered={handleRendered}
              onRenderFailed={renderFailed}
            />
          </View>
        </ScrollView>
      </div>
    </View>
  );
}
