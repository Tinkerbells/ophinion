/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/styles.ts
 * Modifications: Ophinion semantic tokens, typography roles, spacing and radii replace Unistyles
 * theme reads; syntax colors resolve through the shared semantic role map.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { MarkdownStyle } from 'react-native-enriched-markdown';
import type { Colors } from '../../../tokens';
import { metrics, radii, spacing } from '../../../tokens';
import { syntaxColors } from '../../../tokens/syntax';
import { isWeb } from './platform';

// iOS Safari needs the prefix to override the gesture host's selection suppression.
const WEB_CONTAINER = { userSelect: 'text', WebkitUserSelect: 'text' } as const;

export interface MarkdownFonts {
  readonly ui: string;
  readonly mono: string;
  readonly bodySize: number;
  readonly bodyLineHeight: number;
  readonly codeSize: number;
}

export function markdownLinkLook(colors: Colors) {
  return { color: colors.accent, underline: false };
}

export function createMarkdownStyles(
  colors: Colors,
  {
    compact = false,
    muted = false,
    blockGap,
    fonts,
  }: {
    compact?: boolean;
    muted?: boolean;
    blockGap: number;
    fonts: MarkdownFonts;
  },
): {
  markdownStyle: MarkdownStyle & { paragraph: { color: string } };
  selectionColor: string;
  containerStyle?: typeof WEB_CONTAINER;
} {
  const fontSize = compact ? fonts.bodySize : Math.max(fonts.bodySize, 16);
  const lineHeight = compact
    ? Math.round((fontSize * fonts.bodyLineHeight) / Math.max(fonts.bodySize, 1))
    : fonts.bodyLineHeight;
  // Every block is followed by the same gap; the library drops it after the last block.
  const block = { marginTop: 0, marginBottom: blockGap };
  const link = markdownLinkLook(colors);
  const paragraph = {
    fontSize,
    fontFamily: fonts.ui,
    lineHeight,
    color: muted ? colors.foregroundMuted : colors.foreground,
    ...block,
  };
  const heading = (scale: number) => ({
    ...paragraph,
    fontSize: Math.round(fontSize * scale),
    lineHeight: Math.round(fontSize * scale * 1.3),
    fontWeight: 'semibold' as const,
  });
  return {
    containerStyle: isWeb ? WEB_CONTAINER : undefined,
    selectionColor: colors.accentSoft,
    markdownStyle: {
      paragraph,
      h1: heading(1.5),
      h2: heading(1.35),
      h3: heading(1.2),
      h4: heading(1.1),
      h5: heading(1),
      h6: { ...heading(1), color: colors.foregroundMuted },
      list: {
        ...paragraph,
        bulletColor: colors.foregroundMuted,
        markerColor: colors.foregroundMuted,
        gapWidth: spacing[2] - 1,
        itemSpacing: spacing[1],
        marginLeft: spacing[5],
      },
      blockquote: {
        ...paragraph,
        color: colors.foreground,
        backgroundColor: colors.surface1,
        borderColor: colors.borderControl,
        borderWidth: 3,
        borderRadius: radii.md,
        padding: spacing[3],
        gapWidth: spacing[2],
        admonitions: {
          note: { color: colors.accent, backgroundColor: colors.surface1 },
          tip: { color: colors.statusSuccess, backgroundColor: colors.surface1 },
          important: { color: colors.accent, backgroundColor: colors.surface1 },
          warning: { color: colors.statusWarning, backgroundColor: colors.surface1 },
          caution: { color: colors.statusDanger, backgroundColor: colors.surface1 },
        },
      },
      link,
      linkVariants: {
        '^(?!https?://).+': {
          color: link.color,
        },
      },
      code: {
        fontFamily: fonts.mono,
        fontScale: fonts.codeSize / fontSize,
        color: colors.foreground,
        backgroundColor: colors.surface2,
        borderColor: 'transparent',
      },
      codeBlock: {
        ...paragraph,
        fontFamily: fonts.mono,
        fontSize: fonts.codeSize,
        lineHeight: Math.round(fonts.codeSize * 1.45),
        backgroundColor: colors.surface2,
        borderColor: colors.border,
        borderRadius: radii.md,
        padding: spacing[3],
        syntaxColors: syntaxColors(colors),
      },
      table: {
        ...paragraph,
        borderColor: colors.border,
        headerBackgroundColor: colors.surface2,
        headerTextColor: colors.foreground,
        rowEvenBackgroundColor: colors.surface0,
        rowOddBackgroundColor: colors.surface1,
      },
      taskList: {
        checkedTextColor: colors.foregroundMuted,
        checkedColor: colors.accent,
        checkmarkColor: colors.onAccent,
        borderColor: colors.foregroundMuted,
      },
      inlineImage: { size: paragraph.lineHeight },
      image: { ...block, height: 320, resizeMode: 'contain', borderRadius: radii.md },
      thematicBreak: { ...block, color: colors.border, height: metrics.borderWidth },
      math: {
        fontSize,
        color: paragraph.color,
        backgroundColor: 'transparent',
        padding: spacing[2],
        ...block,
        textAlign: 'center',
      },
      inlineMath: {
        color: paragraph.color,
      },
    },
  };
}
