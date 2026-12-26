/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/host.native.tsx
 * Modifications: Ophinion ThemeScheme/tokens and shared code block; sandbox-equivalent WebView
 * runtime bridge with the Ophinion runtime HTML and no Paseo modal/zoom viewer.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, View, type LayoutChangeEvent } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { useTheme, useThemeScheme } from '../../../../../theme';
import { HighlightedCodeBlock } from '../../highlighted-code-block';
import type { MermaidRenderRequest } from './render-model';
import { mermaidRuntimeHtml } from './runtime/html.gen';
import {
  parseMermaidRuntimeMessage,
  serializeMermaidRuntimeRenderMessage,
  type MermaidRuntimeRenderMessage,
} from './runtime/messages';
import { MermaidRuntimeRequestDriver } from './runtime/request-driver';
import type { MarkdownFenceRendererProps } from './types';
import { useMermaidRenderModel } from './use-render-model';

const WEBVIEW_SOURCE = { html: mermaidRuntimeHtml };
const WEBVIEW_ORIGIN_WHITELIST = ['*'];
const MAX_PREVIEW_HEIGHT = 480;
const MEASURING_HEIGHT = 240;

interface MermaidWebViewProps {
  readonly request: MermaidRenderRequest | null;
  readonly onRendered: (message: {
    revision: number;
    source: string;
    colorScheme: 'light' | 'dark';
    height: number;
    width: number;
  }) => void;
  readonly onRenderFailed: (revision: number) => void;
  readonly style?: object;
}

function MermaidWebView({ request, onRendered, onRenderFailed, style }: MermaidWebViewProps) {
  const webViewRef = useRef<WebView | null>(null);
  const driverRef = useRef<MermaidRuntimeRequestDriver | null>(null);
  driverRef.current ??= new MermaidRuntimeRequestDriver();

  const sendRequest = useCallback((current: MermaidRenderRequest | null) => {
    if (!current || !webViewRef.current) return;
    const message: MermaidRuntimeRenderMessage = {
      type: 'render',
      revision: current.revision,
      source: current.source,
      colorScheme: current.colorScheme,
      interactive: false,
    };
    const payload = serializeMermaidRuntimeRenderMessage(message);
    webViewRef.current.injectJavaScript(
      `window.__OPHINION_MERMAID_RUNTIME_RECEIVE__ && window.__OPHINION_MERMAID_RUNTIME_RECEIVE__(${payload}); true;`,
    );
  }, []);

  useEffect(() => {
    sendRequest(driverRef.current?.update(request) ?? null);
  }, [request, sendRequest]);

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      let value: unknown;
      try {
        value = JSON.parse(event.nativeEvent.data);
      } catch {
        return;
      }
      const message = parseMermaidRuntimeMessage(value);
      if (!message) return;
      if (message.type === 'bridgeReady') {
        sendRequest(driverRef.current?.ready() ?? null);
        return;
      }
      if (message.type === 'renderError') {
        onRenderFailed(message.revision);
        sendRequest(driverRef.current?.settled(message.revision, false) ?? null);
        return;
      }
      onRendered(message);
      sendRequest(driverRef.current?.settled(message.revision, true) ?? null);
    },
    [onRenderFailed, onRendered, sendRequest],
  );

  const handleShouldStartLoad = useCallback(
    (load: { url: string }) => load.url === 'about:blank' || load.url.startsWith('data:'),
    [],
  );

  return (
    <WebView
      ref={webViewRef}
      source={WEBVIEW_SOURCE}
      originWhitelist={WEBVIEW_ORIGIN_WHITELIST}
      style={[{ backgroundColor: 'transparent' }, style]}
      onMessage={handleMessage}
      onShouldStartLoadWithRequest={handleShouldStartLoad}
      scrollEnabled={false}
      bounces={false}
      scalesPageToFit={false}
      setSupportMultipleWindows={false}
      allowsLinkPreview={false}
      javaScriptEnabled
    />
  );
}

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
    (message: {
      revision: number;
      source: string;
      colorScheme: 'light' | 'dark';
      height: number;
      width: number;
    }) => {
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

  return (
    <View onLayout={handleLayout} style={{ position: 'relative' }}>
      {!diagramVisible ? <HighlightedCodeBlock code={code} language="mermaid" /> : null}
      <ScrollView
        horizontal={diagramVisible}
        style={
          diagramVisible
            ? { width: '100%' }
            : {
                position: 'absolute',
                left: 0,
                right: 0,
                top: 0,
                height: MEASURING_HEIGHT,
                opacity: 0,
                pointerEvents: 'none',
              }
        }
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
              : { width: containerWidth > 0 ? containerWidth : '100%', height: MEASURING_HEIGHT }
          }
        >
          <MermaidWebView
            request={containerWidth > 0 ? request : null}
            onRendered={handleRendered}
            onRenderFailed={renderFailed}
          />
        </View>
      </ScrollView>
    </View>
  );
}
