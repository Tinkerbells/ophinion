/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/host.tsx
 * Modifications: shared Ophinion code block fallback.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { HighlightedCodeBlock } from '../../highlighted-code-block';
import type { MarkdownFenceRendererProps } from './types';

/** Unsupported platforms keep the fenced source readable and highlighted as code. */
export function MermaidFenceHost({ code }: MarkdownFenceRendererProps) {
  return <HighlightedCodeBlock code={code} language="mermaid" />;
}
