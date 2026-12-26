/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/drawing.tsx
 * Modifications: Ophinion branding attributes and platform probe.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import {
  MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE,
  MARKDOWN_COPY_LANGUAGE_ATTRIBUTE,
} from '../selection-copy/markup';
import { isWeb } from '../platform';

/** Attributes that let selection copy restore the source of a fence drawn as a diagram. */
export function fenceSourceAttributes({ code, language }: { code: string; language: string }) {
  return {
    [MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE]: code,
    [MARKDOWN_COPY_LANGUAGE_ATTRIBUTE]: language,
  };
}

const WRAPPER_STYLE = { display: 'contents' } as const;

/** Marks all of `children` as the drawing of one fence. */
export function FenceDrawing({
  code,
  language,
  children,
}: {
  code: string;
  language: string;
  children: ReactNode;
}) {
  if (!isWeb) return children;
  return (
    <div style={WRAPPER_STYLE} {...fenceSourceAttributes({ code, language })}>
      {children}
    </div>
  );
}
