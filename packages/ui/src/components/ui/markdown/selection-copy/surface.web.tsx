/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/assistant-selection-copy/surface.web.tsx
 * Modifications: Ophinion package paths, branding attributes and workspace selection hooks.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, type ClipboardEvent, type CSSProperties, type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { createMarkdownSelectionClipboardContent } from './content.web';

interface AssistantSelectionCopySurfaceProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}

const DISPLAY_CONTENTS: CSSProperties = { display: 'contents' };

export function AssistantSelectionCopySurface({
  children,
  style,
}: AssistantSelectionCopySurfaceProps) {
  const handleCopy = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    const content = createMarkdownSelectionClipboardContent(selection);
    if (!content) {
      return;
    }

    event.preventDefault();
    event.clipboardData.setData('text/plain', content.plainText);
    event.clipboardData.setData('text/html', content.html);
  }, []);

  return (
    <div onCopy={handleCopy} style={DISPLAY_CONTENTS}>
      <View style={style}>{children}</View>
    </div>
  );
}
