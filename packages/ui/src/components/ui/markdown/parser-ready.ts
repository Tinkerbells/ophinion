/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/parser-ready.ts
 * Modifications: exposes readiness with initialization failure so surfaces can show readable
 * source and a safe notice instead of treating failure as success.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useState } from 'react';
import {
  isMarkdownParserReady,
  preloadMarkdownParser as preloadEngineParser,
} from 'react-native-enriched-markdown';

let markerFailed = false;

/**
 * Starts initializing the web Markdown WASM parser ahead of the first render.
 * Safe to call repeatedly and a no-op on native.
 */
export function preloadMarkdownParser(): void {
  void preloadEngineParser().catch(() => {
    markerFailed = true;
  });
}

export interface MarkdownParserStatus {
  readonly ready: boolean;
  readonly failed: boolean;
}

/**
 * True once synchronous Markdown parsing is available, so surfaces with a loading
 * skeleton can keep it visible instead of collapsing to an empty container while
 * WASM compiles on cold start.
 */
export function useMarkdownParserReady({ enabled = true }: { enabled?: boolean } = {}): boolean {
  return useMarkdownParserStatus({ enabled }).ready;
}

export function useMarkdownParserStatus({
  enabled = true,
}: { enabled?: boolean } = {}): MarkdownParserStatus {
  const [status, setStatus] = useState<MarkdownParserStatus>(() => ({
    ready: isMarkdownParserReady(),
    failed: false,
  }));
  useEffect(() => {
    if (!enabled || status.ready) return undefined;
    if (isMarkdownParserReady()) {
      setStatus({ ready: true, failed: false });
      return undefined;
    }
    let cancelled = false;
    void preloadEngineParser()
      .then(
        () => {
          if (!cancelled) setStatus({ ready: true, failed: false });
        },
        () => {
          if (!cancelled) setStatus({ ready: true, failed: true });
        },
      )
      .finally(() => {
        if (!cancelled && markerFailed) setStatus({ ready: true, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, status.ready]);
  return status;
}
