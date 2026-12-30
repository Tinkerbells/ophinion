/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/highlighted-code-block.tsx
 * Modifications: Ophinion theme tokens, font preferences, layout density and clipboard host
 * replace Unistyles, i18n and Paseo stores; syntax colors resolve through the semantic role map.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { memo, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { InterfaceText as NativeText } from '../../../theme/fonts';
import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { FontContext, useFontStyle } from '../../../theme/fonts';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { syntaxColors, type SyntaxColors } from '../../../tokens/syntax';
import type { HighlightToken } from '@ophinion/highlight/themes';
import { BlockCopyButton, blockCopyGlyphInset, blockCopyRoom } from './block-copy-button';
import { useMarkdownHost } from './host';
import { isWeb } from './platform';
import {
  markdownCopyCodeBlockDataSet,
  markdownCopyDataSet,
  TRAILING_CODE_LINE_BREAKS,
} from './selection-copy/markup';
import { type KeyedLine, useKeyedHighlightedLines } from './utils/highlight-cache';

const LANGUAGE_ALIASES: Record<string, string> = {
  typescript: 'ts',
  javascript: 'js',
  python: 'py',
  rust: 'rs',
  golang: 'go',
  'c++': 'cpp',
  csharp: 'cs',
  'c#': 'cs',
  objc: 'm',
  'objective-c': 'm',
  markdown: 'md',
  elixir: 'ex',
  terraform: 'tf',
  shell: 'sh',
  ruby: 'rb',
  kotlin: 'kt',
  powershell: 'ps1',
  pwsh: 'ps1',
  protobuf: 'proto',
  perl: 'pl',
  latex: 'tex',
  stex: 'tex',
};

export function fenceLanguageToExtension(info: string | null | undefined): string | null {
  if (!info) return null;
  const first = info.trim().split(/\s+/)[0]?.toLowerCase();
  if (!first) return null;
  const normalized = first.replace(/^\./, '');
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

function stripTerminalFenceNewline(code: string): string {
  return code.endsWith('\n') ? code.slice(0, -1) : code;
}

export interface HighlightedCodeBlockProps {
  readonly code: string;
  readonly language: string | null | undefined;
  /** Suppresses the outer border/radius when nested inside another block. */
  readonly nested?: boolean;
}

export const HighlightedCodeBlock = memo(function HighlightedCodeBlock({
  code,
  language,
  nested = false,
}: HighlightedCodeBlockProps) {
  const colors = useTheme();
  const layout = useLayout();
  const t = useMessages();
  const host = useMarkdownHost();
  const { wrap } = useContext(FontContext);
  const codeFont = useFontStyle('code');
  const renderedCode = useMemo(() => stripTerminalFenceNewline(code), [code]);
  const extension = fenceLanguageToExtension(language);
  const keyedLines = useKeyedHighlightedLines(renderedCode, extension);
  const resolvedSyntax = useMemo(() => syntaxColors(colors), [colors]);
  const copyDataSet = useMemo(() => ({ ...markdownCopyCodeBlockDataSet(language) }), [language]);
  const copyCode = useCallback(async () => {
    const content = code.replace(TRAILING_CODE_LINE_BREAKS, '');
    if (!content) return false;
    return host.copyPlainText ? host.copyPlainText(content) : false;
  }, [code, host]);

  const compact = layout.compact;
  const controlSize = Math.max(layout.smallHeight, layout.touch ? metrics.touchTarget : 0);
  const copyRoom = blockCopyRoom(compact, blockCopyGlyphInset(), controlSize);
  const rendered = keyedLines ? renderCodeSegments(keyedLines, resolvedSyntax) : renderedCode;
  const codeText = (
    <NativeText
      selectable
      dataSet={markdownCopyDataSet.code}
      style={[
        codeFont,
        isWeb ? ({ userSelect: 'text' } as object) : null,
        { color: colors.foreground, lineHeight: Math.round(codeFont.fontSize * 1.45) },
      ]}
    >
      {rendered}
    </NativeText>
  );

  const body = wrap ? (
    codeText
  ) : (
    <ScrollView horizontal accessible accessibilityLabel={t('codeBlock')} tabIndex={0}>
      {codeText}
    </ScrollView>
  );

  return (
    <View
      dataSet={copyDataSet}
      style={[
        {
          position: 'relative',
          backgroundColor: colors.surface2,
          borderColor: nested ? 'transparent' : colors.border,
          borderWidth: nested ? 0 : 1,
          borderRadius: nested ? 0 : 8,
          padding: spacing[3],
        },
        copyRoom,
      ]}
    >
      {body}
      <BlockCopyButton onCopy={copyCode} label={t('copyCode')} testID="markdown-copy-code" />
    </View>
  );
});

function renderCodeSegments(keyedLines: KeyedLine[], syntax: SyntaxColors): ReactNode[] {
  const segments: ReactNode[] = [];
  for (let lineIndex = 0; lineIndex < keyedLines.length; lineIndex += 1) {
    const line = keyedLines[lineIndex];
    if (!line) continue;
    if (lineIndex > 0) segments.push(<CodeTextSpan key={`${line.key}-newline`} text="\n" />);
    for (const { key, token } of line.tokens) {
      segments.push(<TokenSpan key={`${line.key}-${key}`} token={token} syntax={syntax} />);
    }
  }
  return segments;
}

function TokenSpan({
  token,
  syntax,
}: {
  readonly token: HighlightToken;
  readonly syntax: Readonly<SyntaxColors>;
}) {
  const color = token.style ? (syntax as Readonly<Record<string, string>>)[token.style] : undefined;
  return <NativeText style={color ? { color } : undefined}>{token.text}</NativeText>;
}

function CodeTextSpan({ text }: { readonly text: string }) {
  return <NativeText>{text}</NativeText>;
}
