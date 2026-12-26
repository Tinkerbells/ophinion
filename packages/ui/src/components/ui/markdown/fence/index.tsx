/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/index.tsx
 * Modifications: Ophinion platform probe and shared UI relative paths.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from 'react';
import { isWeb } from '../platform';
import { endsInOpenFence } from '../streaming-stabilize';
import { mermaidCodeFenceRenderer } from './mermaid';
import {
  codeFencePhase,
  createCodeFenceRegistry,
  type CodeFenceRegistry,
  type CodeFenceRenderer,
} from './registry';
import { splitCodeFences, type CodeFenceSegment } from './split';

export type { CodeFence, CodeFencePhase, CodeFenceRegistry, CodeFenceRenderer } from './registry';
export { FencedCodeBlock } from './code-block';
export { FenceDrawing } from './drawing';

/** The built-in renderers plus a surface's own. */
export function createSurfaceCodeFenceRegistry(
  additions: readonly CodeFenceRenderer[] = [],
): CodeFenceRegistry {
  return createCodeFenceRegistry([...additions, mermaidCodeFenceRenderer]);
}

/** The renderers of the Markdown below. Provide another registry to add renderers to a surface. */
export const CodeFenceRegistryContext = createContext(createSurfaceCodeFenceRegistry());

const InOpenFenceContext = createContext(false);

/**
 * What to draw for one Markdown document, in order. An engine that can replace a code block itself
 * gets the document whole, and asks `useRenderedCodeFence` for each of its blocks.
 */
export function useCodeFenceSegments(markdown: string, streaming: boolean): CodeFenceSegment[] {
  const registry = useContext(CodeFenceRegistryContext);
  return useMemo(
    () =>
      isWeb
        ? [{ kind: 'markdown', key: 'markdown:start', source: markdown }]
        : splitCodeFences(markdown, { registry, streaming }),
    [markdown, registry, streaming],
  );
}

/** Tells `useRenderedCodeFence` which document its block belongs to. */
export function CodeFenceDocument({
  markdown,
  streaming,
  children,
}: {
  markdown: string;
  streaming: boolean;
  children: ReactNode;
}) {
  const inOpenFence = useMemo(
    () => isWeb && streaming && endsInOpenFence(markdown),
    [markdown, streaming],
  );
  return <InOpenFenceContext.Provider value={inOpenFence}>{children}</InOpenFenceContext.Provider>;
}

/** The element that replaces a code block of the surrounding document, or `null` to keep it. */
export function useRenderedCodeFence({
  code,
  language,
  endsDocument,
}: {
  code: string;
  language: string;
  endsDocument: boolean;
}): ReactElement | null {
  const registry = useContext(CodeFenceRegistryContext);
  const inOpenFence = useContext(InOpenFenceContext);
  return registry.render({
    // The web engine keeps the final line ending that the other engines' fences never had.
    code: code.replace(/\r?\n$/, ''),
    language,
    phase: codeFencePhase({ inOpenFence, endsDocument }),
  });
}
