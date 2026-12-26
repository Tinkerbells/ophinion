/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/renderer.tsx
 * Modifications: Ophinion tokens, typography, layout density, host seams, destination policy,
 * parser readiness and shared image preview/feedback primitives replace Paseo plugins, commands,
 * forge shorthand, i18n, toast and Unistyles styling.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { Fragment, memo, useCallback, useId, useMemo, useState } from 'react';
import { View } from 'react-native';
import {
  EnrichedMarkdownText,
  type LinkPressEvent,
  type MarkdownStyle,
} from 'react-native-enriched-markdown';

import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { useFontStyle } from '../../../theme/fonts';
import { spacing, typography } from '../../../tokens';
import { Alert } from '../feedback';
import { Stack, Text } from '../layout';
import { MarkdownBlockStack } from './block-stack';
import { classifyAssistantFileLink, safeHttpUrl, safeHttpsUrl } from './file-links';
import { CodeFenceDocument, useCodeFenceSegments } from './fence';
import { useMarkdownHost, type MarkdownFileLinkTarget } from './host';
import { MarkdownImagePreview } from './image-preview';
import { useMarkdownSource } from './images';
import { LinkMenu, useLinkMenuLongPress, type LinkMenuSubject } from './link-menu';
import { LinkModeContext, type LinkMode } from './link-mode';
import { isWeb } from './platform';
import { useMarkdownParserStatus } from './parser-ready';
import { WEB_RENDERERS } from './renderers';
import {
  PENDING_MARKDOWN_IMAGE,
  type MarkdownDestinations,
  type MarkdownLinkSource,
} from './source';
import { PENDING_MARKDOWN_LINK } from './streaming';
import { createMarkdownStyles } from './styles';
import { createStreamingMarkdownSplitter, createStreamingMarkdownStabilizer } from './streaming';

export type { MarkdownDestinations } from './source';
export type MarkdownSoftBreaks = 'break' | 'join';
export type MarkdownLinkVariants = NonNullable<MarkdownStyle['linkVariants']>;

const MD4C_FLAGS = {
  latexMath: true,
  hardSoftBreaks: true,
  admonitions: true,
  superscript: true,
};
const JOINED_SOFT_BREAKS_MD4C_FLAGS = { ...MD4C_FLAGS, hardSoftBreaks: false };

export interface MarkdownRendererProps {
  readonly text: string;
  /** Compact reading typography, used by reasoning and narrow nested surfaces. */
  readonly compact?: boolean;
  /** Uses the muted foreground for secondary prose. */
  readonly muted?: boolean;
  readonly selectable?: boolean;
  readonly streaming?: boolean;
  /**
   * Which link and image destinations are allowed.
   * - "host" (default): host/workspace file links, host images, and web URLs.
   * - "https": absolute https:// links and images only; never reads host files or recognizes
   *   local paths.
   */
  readonly destinations?: MarkdownDestinations;
  /** Whether single newlines inside a paragraph break the line ("break") or join ("join"). */
  readonly softBreaks?: MarkdownSoftBreaks;
  /** Stable occurrence identity for image resolutions across remounts. */
  readonly occurrenceKey?: string;
  /** Optional document path context for relative host images. */
  readonly workspaceRoot?: string;
  readonly filePath?: string;
}

interface MarkdownPartProps extends MarkdownRendererProps {
  readonly preStabilized?: boolean;
  /** Identity of the message's image resolutions, shared by its parts. */
  readonly imageOccurrence: string;
}

type ReadMarkdownLink =
  | { readonly kind: 'web'; readonly url: string }
  | {
      readonly kind: 'file';
      readonly source: MarkdownLinkSource;
      readonly target: MarkdownFileLinkTarget;
    }
  | { readonly kind: 'inert' };

function linkModeOf(link: ReadMarkdownLink, canOpenFile: boolean): LinkMode {
  if (link.kind === 'inert') return 'inert';
  if (link.kind === 'file' && !canOpenFile) return 'inert';
  return 'navigate';
}

function MarkdownPlaceholder({
  text,
  muted,
  testID,
}: {
  readonly text: string;
  readonly muted: boolean;
  readonly testID?: string;
}) {
  return (
    <View aria-busy testID={testID ?? 'markdown-placeholder'}>
      <Text variant="body" muted={muted} measure>
        {text}
      </Text>
    </View>
  );
}

/** All Markdown surfaces share the same engine and source adaptation. */
export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const parserStatus = useMarkdownParserStatus({ enabled: isWeb });
  if (isWeb && !parserStatus.ready) {
    return (
      <MarkdownPlaceholder
        text={props.text}
        muted={props.muted === true}
        testID="markdown-placeholder"
      />
    );
  }
  if (isWeb && parserStatus.failed) {
    return (
      <Stack gap={2}>
        <Alert
          title="Markdown rendering unavailable"
          message="Showing the message source because the Markdown parser could not start."
        />
        <Text variant="body" muted={props.muted === true} measure>
          {props.text}
        </Text>
      </Stack>
    );
  }
  if (props.text.trim().length === 0) return null;
  return <MarkdownDocument {...props} />;
});

function MarkdownDocument(props: MarkdownRendererProps) {
  const [split] = useState(createStreamingMarkdownSplitter);
  const [stabilizeTail] = useState(() => createStreamingMarkdownStabilizer().stabilize);
  const ownOccurrence = useId();
  const imageOccurrence = props.occurrenceKey ?? ownOccurrence;
  const { head, tail } = props.streaming ? split(props.text) : { head: [], tail: '' };
  const parts =
    head.length === 0
      ? [{ text: props.text, streaming: props.streaming === true }]
      : head.map((text) => ({ text, streaming: false }));
  const stableTail = head.length === 0 ? '' : stabilizeTail(tail);
  let partStart = 0;

  return (
    <MarkdownBlockStack>
      {parts.map((part) => {
        const start = partStart;
        partStart += part.text.length;
        return (
          <MarkdownPart
            key={start}
            {...props}
            text={part.text}
            streaming={part.streaming}
            imageOccurrence={imageOccurrence}
          />
        );
      })}
      {stableTail.trim().length > 0 ? (
        <MarkdownPart
          key="tail"
          {...props}
          text={stableTail}
          streaming
          preStabilized
          imageOccurrence={imageOccurrence}
        />
      ) : null}
    </MarkdownBlockStack>
  );
}

const MarkdownPart = memo(function MarkdownPart({
  text,
  compact = false,
  muted = false,
  selectable = true,
  streaming = false,
  preStabilized = false,
  destinations = 'host',
  softBreaks = 'break',
  workspaceRoot,
  filePath,
  imageOccurrence,
}: MarkdownPartProps) {
  const colors = useTheme();
  const layout = useLayout();
  const host = useMarkdownHost();
  const httpsOnly = destinations === 'https';
  const stabilizerRef = useState(() => createStreamingMarkdownStabilizer())[0];
  const stabilizedText = useMemo(() => {
    if (!streaming || preStabilized) return text;
    return stabilizerRef.stabilize(text);
  }, [stabilizerRef, streaming, preStabilized, text]);
  const source = useMarkdownSource(
    stabilizedText,
    { workspaceRoot, filePath },
    { destinations },
    imageOccurrence,
    { streaming },
  );
  const { markdown, imageSources, linkRecognition, linkSource } = source;
  const [image, setImage] = useState<{ readonly uri: string; readonly alt: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const readLink = useCallback(
    ({ url, sourceType }: LinkPressEvent): ReadMarkdownLink => {
      if (streaming && url === PENDING_MARKDOWN_LINK) return { kind: 'inert' };
      if (httpsOnly) {
        const safe = safeHttpsUrl(url);
        return safe ? { kind: 'web', url: safe } : { kind: 'inert' };
      }
      const web = safeHttpUrl(url);
      if (web) return { kind: 'web', url: web };
      const explicitLink = sourceType === 'markdown' || sourceType === undefined;
      const classified = classifyAssistantFileLink(url, {
        workspaceRoot,
        explicitLink,
        decodeHref: explicitLink,
      });
      if (classified && classified.kind !== 'external') {
        return { kind: 'file', source: linkSource(url, sourceType), target: classified.target };
      }
      return { kind: 'inert' };
    },
    [streaming, httpsOnly, workspaceRoot, linkSource],
  );
  const linkMode = useCallback(
    (link: LinkPressEvent) => linkModeOf(readLink(link), host.openFileLink !== undefined),
    [host.openFileLink, readLink],
  );
  const pressLink = useCallback(
    (event: LinkPressEvent) => {
      const link = readLink(event);
      if (link.kind === 'web') {
        Promise.resolve(host.openExternalUrl?.(link.url)).catch(() => {
          setNotice('Could not open this link.');
          host.onNotice?.('Could not open this link.');
        });
      } else if (link.kind === 'file') {
        if (!host.openFileLink) return;
        Promise.resolve(host.openFileLink(link.target)).catch(() => {
          setNotice('Could not open this file.');
          host.onNotice?.('Could not open this file.');
        });
      }
    },
    [host, readLink],
  );
  const describeLink = useCallback(
    (pressed: LinkPressEvent): LinkMenuSubject | null => {
      const link = readLink(pressed);
      if (link.kind === 'inert') return null;
      if (link.kind === 'web') {
        return {
          kind: 'link',
          mode: linkModeOf(link, host.openFileLink !== undefined),
          url: link.url,
        };
      }
      return {
        kind: 'link',
        mode: linkModeOf(link, host.openFileLink !== undefined),
        url: link.source.href,
        ...(link.source.sourceType === undefined ? {} : { source: link.source }),
      };
    },
    [host.openFileLink, readLink],
  );
  const pressImage = useCallback((event: { readonly url: string; readonly altText?: string }) => {
    if (event.url !== PENDING_MARKDOWN_IMAGE) {
      setImage({ uri: event.url, alt: event.altText ?? '' });
    }
  }, []);
  const closeImage = useCallback(() => setImage(null), []);
  const linkMenuGestures = useLinkMenuLongPress(markdown);

  const uiFont = useFontStyle(
    'interface',
    compact ? typography.fontSize.label : typography.fontSize.body,
    compact ? typography.lineHeight.label : typography.lineHeight.body,
  );
  const codeFont = useFontStyle('code');
  const blockGap = layout.compact ? spacing[3] : spacing[4];
  const markdownStyle = useMemo(
    () =>
      createMarkdownStyles(colors, {
        compact,
        muted,
        blockGap,
        fonts: {
          ui: uiFont.fontFamily ?? typography.fontFamily.sans,
          mono: codeFont.fontFamily ?? typography.fontFamily.mono,
          bodySize: uiFont.fontSize,
          bodyLineHeight: uiFont.lineHeight,
          codeSize: codeFont.fontSize,
        },
      }),
    [
      blockGap,
      codeFont.fontFamily,
      codeFont.fontSize,
      colors,
      compact,
      muted,
      uiFont.fontFamily,
      uiFont.fontSize,
      uiFont.lineHeight,
    ],
  );
  const segments = useCodeFenceSegments(markdown, streaming);
  const linkProps = isWeb ? { renderers: WEB_RENDERERS } : (linkMenuGestures ?? {});

  return (
    <LinkModeContext.Provider value={linkMode}>
      <CodeFenceDocument markdown={markdown} streaming={streaming}>
        <LinkMenu describeLink={describeLink}>
          <MarkdownBlockStack imageSources={imageSources}>
            {segments.map((segment) =>
              segment.kind === 'fence' ? (
                <Fragment key={segment.key}>{segment.element}</Fragment>
              ) : (
                <EnrichedMarkdownText
                  key={segment.key}
                  markdown={segment.source}
                  markdownStyle={markdownStyle.markdownStyle}
                  flavor="github"
                  selectionColor={markdownStyle.selectionColor}
                  selectable={selectable}
                  md4cFlags={softBreaks === 'join' ? JOINED_SOFT_BREAKS_MD4C_FLAGS : MD4C_FLAGS}
                  linkRecognition={linkRecognition}
                  enableTaskListItemToggle={false}
                  enableLinkPreview={false}
                  enableBlockContextMenu={false}
                  streamingAnimation={false}
                  onLinkPress={pressLink}
                  onImagePress={pressImage}
                  {...linkProps}
                />
              ),
            )}
          </MarkdownBlockStack>
        </LinkMenu>
      </CodeFenceDocument>
      <MarkdownImagePreview source={image} onClose={closeImage} />
      {notice ? <Alert title="Action unavailable" message={notice} /> : null}
    </LinkModeContext.Provider>
  );
});
