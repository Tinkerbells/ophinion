/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream files: packages/app/src/components/markdown/block-copy-button.tsx and
 * packages/app/src/components/ui/copy-icon-button.tsx
 * Modifications: shared Ophinion IconButton/PressHighlight sizing, labels and copied state,
 * always reachable by keyboard and touch without hover-only opacity.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import Check from 'lucide-react-native/icons/check';
import Copy from 'lucide-react-native/icons/copy';

import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { PressHighlight } from '../controls/button';
import { markdownCopyDataSet } from './selection-copy/markup';

const COPIED_RESET_MS = 1500;

/** How far the copy glyph sits from the top and trailing edges of its block. */
export function blockCopyGlyphInset(): number {
  return spacing[2] + spacing[1];
}

/**
 * Room a block reserves so the control never covers its text. Compact layouts always
 * show the control, so it gets a band above the body and the text keeps the full width.
 * Wide layouts reserve a narrow trailing column.
 */
export function blockCopyRoom(compact: boolean, glyphInset: number, controlSize: number) {
  if (compact) {
    return { paddingTop: glyphInset + controlSize + glyphInset };
  }
  return { paddingRight: controlSize + glyphInset };
}

export interface BlockCopyButtonProps {
  /** Writes the block to the clipboard. Resolves false, or rejects, when nothing was written. */
  readonly onCopy: () => Promise<boolean>;
  /** The block's accessible action label, for example "Copy code". */
  readonly label: string;
  readonly testID?: string;
}

/** The copy control in the top trailing corner of a Markdown block. */
export function BlockCopyButton({ onCopy, label, testID }: BlockCopyButtonProps) {
  const colors = useTheme();
  const layout = useLayout();
  const t = useMessages();
  const [copied, setCopied] = useState(false);
  const copiedAt = useRef(0);
  const writing = useRef(false);

  useEffect(() => {
    if (!copied) return undefined;
    const reset = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => clearTimeout(reset);
  }, [copied]);

  async function handlePress() {
    if (writing.current) return;
    writing.current = true;
    try {
      const written = await onCopy();
      if (!written) return;
      copiedAt.current += 1;
      setCopied(true);
      AccessibilityInfo.announceForAccessibility(t('copied'));
    } catch {
      // A refused clipboard write keeps the control available for another attempt.
    } finally {
      writing.current = false;
    }
  }

  const controlSize = Math.max(layout.smallHeight, layout.touch ? metrics.touchTarget : 0);
  const inset = blockCopyGlyphInset();

  return (
    <View
      dataSet={markdownCopyDataSet.ignore}
      style={{ position: 'absolute', top: inset, right: inset, zIndex: 1 }}
    >
      <PressHighlight
        onPress={() => void handlePress()}
        accessibilityLabel={copied ? t('copied') : label}
        testID={testID}
        className="items-center justify-center rounded-md border border-transparent bg-surface2"
        style={{ width: controlSize, height: controlSize }}
      >
        <View accessible={false} pointerEvents="none">
          {copied ? (
            <Check size={metrics.iconSize.sm} color={colors.statusSuccess} />
          ) : (
            <Copy size={metrics.iconSize.sm} color={colors.foregroundMuted} />
          )}
        </View>
      </PressHighlight>
    </View>
  );
}
