/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/components/markdown/occurrence-context.ts
 * Modifications: Ophinion package paths responsive to the shared UI layer and branding.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { createContext, createElement, useCallback, useContext, type ReactNode } from 'react';

export interface MarkdownOccurrenceContextValue {
  /** Stable occurrence identity for a rendered timeline item across virtualization remounts. */
  occurrenceKey?: string;
  /** Timestamp (ms) of the rendered timeline item, used to reuse snapshots for completed history. */
  itemTimestampMs?: number;
  /** True for mutable surfaces (previews, plugin screens/panels) that retain while mounted and revalidate via ifRevision when reopened. */
  ephemeral?: boolean;
}

export const MarkdownOccurrenceContext = createContext<MarkdownOccurrenceContextValue>({});

export function useMarkdownOccurrenceContext(): MarkdownOccurrenceContextValue {
  return useContext(MarkdownOccurrenceContext);
}

/** Rebuilds the enclosing Markdown occurrence context across React Native portals. */
export function useMarkdownOccurrenceBridge() {
  const value = useMarkdownOccurrenceContext();
  return useCallback(
    (children: ReactNode) => createElement(MarkdownOccurrenceContext.Provider, { value }, children),
    [value],
  );
}
