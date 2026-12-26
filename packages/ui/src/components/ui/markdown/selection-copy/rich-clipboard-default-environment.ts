/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/utils/rich-clipboard-default-environment.ts
 * Modifications: Ophinion package paths, branding attributes and workspace selection hooks.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import * as Clipboard from 'expo-clipboard';
import { isWeb } from '../platform';
import type { MarkdownClipboardEnvironment, RichClipboardWriter } from './rich-clipboard';

export function getDefaultMarkdownClipboardEnvironment(): MarkdownClipboardEnvironment {
  return {
    richWriter: getWebRichClipboardWriter(),
    writePlainText: (text) => Clipboard.setStringAsync(text),
  };
}

function getWebRichClipboardWriter(): RichClipboardWriter | null {
  if (!isWeb) {
    return null;
  }
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.write !== 'function') {
    return null;
  }
  if (typeof ClipboardItem === 'undefined') {
    return null;
  }

  return {
    supportsHtml: () =>
      typeof ClipboardItem.supports !== 'function' || ClipboardItem.supports('text/html'),
    write: async (data) => {
      await navigator.clipboard.write([new ClipboardItem(data)]);
    },
  };
}
