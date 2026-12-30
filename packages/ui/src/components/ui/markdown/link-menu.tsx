/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/link-menu/index.tsx
 * Modifications: Ophinion AdaptiveModalSheet/Button primitives and host callbacks replace the
 * Paseo context menu, file actions and toast infrastructure; one menu serves every rendered link.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { LinkContextMenuEvent } from 'react-native-enriched-markdown';

import { useMessages } from '../../../messages';
import { Button } from '../controls/button';
import { Alert } from '../feedback';
import { Text } from '../layout';
import { AdaptiveModalSheet } from '../overlays';
import { Inline, Stack } from '../layout';
import { useMarkdownHost } from './host';
import type { LinkMode } from './link-mode';
import type { MarkdownLinkSource } from './source';
import { isWeb } from './platform';

export interface LinkMenuLink {
  readonly url: string;
  readonly sourceType?: 'markdown' | 'text' | 'inline-code';
}

export interface LinkMenuSubject {
  readonly kind: 'link';
  readonly mode: LinkMode;
  readonly url: string;
  readonly source?: MarkdownLinkSource;
}

type OpenLinkMenu = (link: LinkMenuLink) => boolean;

const LinkMenuContext = createContext<OpenLinkMenu | null>(null);

export function useOpenLinkMenu(): OpenLinkMenu | null {
  return useContext(LinkMenuContext);
}

/** One menu for every link in a piece of Markdown. Adds no layout of its own. */
export function LinkMenu({
  describeLink,
  children,
}: {
  readonly describeLink: (link: LinkMenuLink) => LinkMenuSubject | null;
  readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState<LinkMenuSubject | null>(null);
  const describeRef = useRef(describeLink);
  describeRef.current = describeLink;

  const open = useCallback((link: LinkMenuLink): boolean => {
    const subject = describeRef.current(link);
    if (!subject) return false;
    setOpened(subject);
    return true;
  }, []);

  const close = useCallback(() => setOpened(null), []);

  return (
    <LinkMenuContext.Provider value={open}>
      {children}
      <LinkMenuSheet subject={opened} onClose={close} />
    </LinkMenuContext.Provider>
  );
}

function LinkMenuSheet({
  subject,
  onClose,
}: {
  readonly subject: LinkMenuSubject | null;
  readonly onClose: () => void;
}) {
  const host = useMarkdownHost();
  const t = useMessages();
  const [notice, setNotice] = useState<string | null>(null);
  const open = subject !== null && subject.mode === 'navigate';
  const label = subject?.kind === 'link' ? subject.url : '';

  async function handleOpen() {
    if (!subject) return;
    try {
      if (subject.source && host.openFileLink) {
        await host.openFileLink({
          raw: subject.url,
          path: subject.source.href,
        });
      } else if (host.openExternalUrl) {
        await host.openExternalUrl(subject.url);
      }
      onClose();
    } catch {
      setNotice(t('couldNotOpenLink'));
      host.onNotice?.(t('couldNotOpenLink'));
    }
  }

  async function handleCopy() {
    if (!subject) return;
    const written = host.copyPlainText ? await host.copyPlainText(subject.url) : false;
    if (written) {
      setNotice(null);
      onClose();
    } else {
      setNotice(t('couldNotCopyLink'));
      host.onNotice?.(t('couldNotCopyLink'));
    }
  }

  return (
    <AdaptiveModalSheet open={subject !== null} title={t('link')} onClose={onClose}>
      <Stack gap={3}>
        {notice ? <Alert title={t('linkUnavailable')} message={notice} /> : null}
        <Text variant="body">{label}</Text>
        <Inline gap={2}>
          {open ? <Button onPress={() => void handleOpen()}>{t('openLink')}</Button> : null}
          <Button variant="outline" onPress={() => void handleCopy()}>
            {t('copyLink')}
          </Button>
        </Inline>
      </Stack>
    </AdaptiveModalSheet>
  );
}

/**
 * Long press and right click on a link for the native text view. Web links open the menu
 * themselves from their context menu event.
 */
export function useLinkMenuLongPress(markdown: string) {
  const open = useOpenLinkMenu();
  const onTouchStart = useCallback(() => undefined, []);
  const onLinkLongPress = useCallback(
    ({ url }: { url: string }) => {
      const sourceType = markdown.includes(`](${url}`) ? 'markdown' : 'text';
      open?.({ url, sourceType });
    },
    [markdown, open],
  );
  const onLinkContextMenu = useCallback(
    ({ url, sourceType }: LinkContextMenuEvent) => {
      open?.({ url, sourceType });
    },
    [open],
  );
  return useMemo(
    () => (isWeb ? null : { onTouchStart, onLinkLongPress, onLinkContextMenu }),
    [onTouchStart, onLinkLongPress, onLinkContextMenu],
  );
}
