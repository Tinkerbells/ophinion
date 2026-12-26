/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/renderers.web.tsx
 * Modifications: Ophinion destination policy, link menu, shared quote and code blocks replace
 * Paseo internal links, tooltips, forge shorthand and Unistyles classes.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  useCallback,
  useContext,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import {
  registerKaTeXStyleLoader,
  type CodeBlockRendererProps,
  type LinkRendererProps,
  type MarkdownRenderers,
} from 'react-native-enriched-markdown';

import { safeHttpUrl, safeHttpsUrl } from './file-links';
import { FencedCodeBlock, useRenderedCodeFence } from './fence';
import { useOpenLinkMenu } from './link-menu';
import { LinkModeContext } from './link-mode';
import { WebBlockquote } from './quote-block.web';
import { MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE } from './selection-copy/markup';
import { isRecognizedLink } from './source';
import { PENDING_MARKDOWN_LINK } from './streaming';

function WebCodeBlock({ code, language, endsDocument }: CodeBlockRendererProps) {
  const rendered = useRenderedCodeFence({ code, language, endsDocument });
  return rendered ?? <FencedCodeBlock code={code} language={language} />;
}

// The library styles links inline, so a stylesheet :hover rule cannot underline them.
const LINK_HOVER_STYLE = { textDecoration: 'underline' } as const;

function wrappingLinkStyle(style: CSSProperties | undefined): CSSProperties {
  return { ...style, overflowWrap: 'anywhere' };
}

function usePressableLinkProps(base: CSSProperties | undefined) {
  const [hovered, setHovered] = useState(false);
  const onMouseEnter = useCallback(() => setHovered(true), []);
  const onMouseLeave = useCallback(() => setHovered(false), []);
  const style = useMemo(
    () => ({
      ...wrappingLinkStyle(base),
      cursor: 'pointer',
      ...(hovered ? LINK_HOVER_STYLE : null),
    }),
    [base, hovered],
  );
  return { style, onMouseEnter, onMouseLeave };
}

function InertWebLink({
  anchorProps,
  children,
}: Pick<LinkRendererProps, 'anchorProps' | 'children'>) {
  return <span style={wrappingLinkStyle(anchorProps.style)}>{children}</span>;
}

function WebLink(props: LinkRendererProps) {
  const mode = useContext(LinkModeContext)(props.link);
  const pendingDestination = props.link.url === PENDING_MARKDOWN_LINK;
  if (!props.link.url || pendingDestination) {
    // md4c surfaces an unresolved shortcut reference as an empty-destination link, and the
    // streaming stabilizer turns a bracket label into a pending destination; keep the author's
    // brackets literal instead of dropping them or flashing a broken anchor.
    return <span style={wrappingLinkStyle(props.anchorProps.style)}>[{props.children}]</span>;
  }
  if (mode === 'inert') {
    return <InertWebLink anchorProps={props.anchorProps}>{props.children}</InertWebLink>;
  }
  return <NavigableWebLink {...props} />;
}

function stripNavigationProps(
  anchorProps: LinkRendererProps['anchorProps'],
): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...anchorProps };
  for (const key of [
    'href',
    'target',
    'rel',
    'style',
    'onMouseEnter',
    'onMouseLeave',
    'onContextMenu',
  ]) {
    delete rest[key];
  }
  return rest;
}

function NavigableWebLink({ link, anchorProps, children }: LinkRendererProps) {
  const openLinkMenu = useOpenLinkMenu();
  const pressableProps = usePressableLinkProps(anchorProps.style);
  const recognized = isRecognizedLink(link);
  const external = link.sourceType === 'markdown' || link.sourceType === undefined;
  const safeHref = external ? safeHttpUrl(link.url) : safeHttpsUrl(link.url);
  const hasAddress = safeHref !== undefined;
  const libraryContextMenu = anchorProps.onContextMenu;
  const rest = stripNavigationProps(anchorProps);
  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (openLinkMenu?.({ url: link.url, sourceType: link.sourceType })) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      libraryContextMenu?.(event);
    },
    [libraryContextMenu, link.sourceType, link.url, openLinkMenu],
  );
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLAnchorElement>) => {
      if (hasAddress) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.currentTarget.click();
    },
    [hasAddress],
  );
  return (
    <a
      {...rest}
      {...pressableProps}
      {...(recognized ? { [MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE]: 'true' } : {})}
      {...(hasAddress
        ? { href: safeHref, target: '_blank', rel: 'noopener noreferrer' }
        : { role: 'link', tabIndex: 0, onKeyDown: handleKeyDown })}
      onContextMenu={handleContextMenu}
    >
      {children}
    </a>
  );
}

registerKaTeXStyleLoader(async () => {
  const mod = await import('./katex-styles.web');
  mod.ensureKaTeXStyles();
});

export const WEB_RENDERERS: MarkdownRenderers = {
  codeBlock: WebCodeBlock,
  link: WebLink,
  blockquote: WebBlockquote,
};
