/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/quote-block.web.tsx
 * Modifications: Ophinion host clipboard, layout density, shared copy control and tokens.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, useRef } from 'react';
import type { BlockquoteRendererProps } from 'react-native-enriched-markdown';
import type { CSSProperties } from 'react';

import { useLayout } from '../../../environment';
import { metrics } from '../../../tokens';
import { BlockCopyButton, blockCopyGlyphInset, blockCopyRoom } from './block-copy-button';
import { useMarkdownHost } from './host';
import { createElementClipboardContent } from './selection-copy/content.web';

/** A quote with a control that copies its body, retaining nested Markdown and code controls. */
export function WebBlockquote({ blockquoteProps, children }: BlockquoteRendererProps) {
  const quote = useRef<HTMLQuoteElement>(null);
  const layout = useLayout();
  const host = useMarkdownHost();
  const controlSize = Math.max(layout.smallHeight, layout.touch ? metrics.touchTarget : 0);
  const room = blockCopyRoom(layout.compact, blockCopyGlyphInset(), controlSize);
  const style = {
    ...blockquoteProps.style,
    position: 'relative' as const,
    ...room,
  } as CSSProperties;

  const copy = useCallback(async () => {
    const content = quote.current ? createElementClipboardContent(quote.current) : null;
    if (!content) return false;
    return host.copyRich ? host.copyRich(content) : false;
  }, [host]);

  return (
    <blockquote {...blockquoteProps} ref={quote} style={style}>
      <BlockCopyButton onCopy={copy} label="Copy quote" testID="markdown-copy-quote" />
      {children}
    </blockquote>
  );
}
