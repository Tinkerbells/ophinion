/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/block-stack.tsx
 * Modifications: Ophinion layout spacing tokens and selection-copy image source dataset.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';
import { View } from 'react-native';

import { useLayout } from '../../../environment';
import { spacing } from '../../../tokens';
import { isWeb } from './platform';
import { markdownCopyImageSourcesDataSet } from './selection-copy/markup';

/** Stacks Markdown blocks rendered as separate views with the same gap the text puts between its blocks. */
export function MarkdownBlockStack({
  imageSources,
  children,
}: {
  readonly imageSources?: Record<string, string>;
  readonly children: ReactNode;
}) {
  const { compact } = useLayout();
  return (
    <View
      style={{ gap: compact ? spacing[3] : spacing[4] }}
      dataSet={isWeb && imageSources ? markdownCopyImageSourcesDataSet(imageSources) : undefined}
    >
      {children}
    </View>
  );
}
