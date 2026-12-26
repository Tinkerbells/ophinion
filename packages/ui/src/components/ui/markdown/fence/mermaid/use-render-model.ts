/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/use-render-model.ts
 * Modifications: Ophinion package paths and runtime bridge naming.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, useEffect, useMemo, useReducer } from 'react';
import {
  createMermaidRenderModel,
  getMermaidRenderRequest,
  reduceMermaidRenderModel,
  type DiagramColorScheme,
  type DiagramDimensions,
  type RenderedDiagram,
} from './render-model';
import { containsUnsafeMermaidSource } from './source-policy';
import type { CodeFencePhase } from '../registry';

const renderCache = new Map<string, RenderedDiagram>();
const RENDER_CACHE_LIMIT = 50;

function cacheKey(source: string, colorScheme: DiagramColorScheme): string {
  return `${colorScheme}\u0000${source}`;
}

function readCachedRender(source: string, colorScheme: DiagramColorScheme): RenderedDiagram | null {
  return renderCache.get(cacheKey(source, colorScheme)) ?? null;
}

function cacheRender(rendered: RenderedDiagram): void {
  if (renderCache.size >= RENDER_CACHE_LIMIT) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) {
      renderCache.delete(oldest);
    }
  }
  renderCache.set(cacheKey(rendered.source, rendered.colorScheme), rendered);
}

export function useMermaidRenderModel({
  source,
  phase,
  colorScheme,
}: {
  source: string;
  phase: CodeFencePhase;
  colorScheme: DiagramColorScheme;
}) {
  const renderInput = useMemo(
    () => ({
      source,
      phase,
      colorScheme,
      rejected: containsUnsafeMermaidSource(source),
      cached: readCachedRender(source, colorScheme),
    }),
    [colorScheme, phase, source],
  );
  const [state, dispatch] = useReducer(
    reduceMermaidRenderModel,
    renderInput,
    createMermaidRenderModel,
  );

  useEffect(() => {
    dispatch({ type: 'inputChanged', input: renderInput });
  }, [renderInput]);

  const rendered = useCallback(
    (response: {
      revision: number;
      source: string;
      colorScheme: DiagramColorScheme;
      dimensions: DiagramDimensions;
    }) => {
      const cached: RenderedDiagram = {
        source: response.source,
        colorScheme: response.colorScheme,
        ...response.dimensions,
      };
      cacheRender(cached);
      dispatch({
        type: 'rendered',
        revision: response.revision,
        source: response.source,
        colorScheme: response.colorScheme,
        dimensions: response.dimensions,
      });
    },
    [],
  );
  const renderFailed = useCallback((revision: number) => {
    dispatch({ type: 'renderFailed', revision });
  }, []);

  return {
    state,
    request: getMermaidRenderRequest(state),
    rendered,
    renderFailed,
  };
}
