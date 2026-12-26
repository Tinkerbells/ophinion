/*
 * New Ophinion module: host seams for the shared Markdown renderer. The renderer never reads
 * workspace files, opens pages or writes rich clipboard content directly; surfaces supply these
 * callbacks so trusted workspace content and restricted external content share one policy seam.
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';

import { writeMessageClipboard } from '../shell/message-clipboard';
import { openExternalUrl as openWithPlatform } from './open-url';
import { getDefaultMarkdownClipboardEnvironment } from './selection-copy/rich-clipboard-default-environment';
import {
  writeClipboardContent,
  type MarkdownClipboardContent,
} from './selection-copy/rich-clipboard';
import { safeHttpUrl } from './file-links';

export interface MarkdownFileLinkTarget {
  readonly raw: string;
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export interface MarkdownImageResolutionRequest {
  readonly source: string;
  readonly workspaceRoot?: string;
  readonly filePath?: string;
}

export type MarkdownImageResolver = (
  request: MarkdownImageResolutionRequest,
) => string | null | Promise<string | null>;

export interface MarkdownHostValue {
  /** Opens an absolute http(s) URL after the host's scheme check. */
  openExternalUrl?: (url: string) => void | Promise<void>;
  /** Opens a workspace/host file link. Absent leaves recognized file links inert but styled. */
  openFileLink?: (target: MarkdownFileLinkTarget) => void | Promise<void>;
  /** Resolves a local or relative image source to displayable URI. Absent reads no host files. */
  resolveImage?: MarkdownImageResolver;
  /** Writes a plain-text copy. Defaults to the shared message clipboard helper. */
  copyPlainText?: (text: string) => Promise<boolean>;
  /** Writes a rich/Markdown clipboard payload where available, with plain fallback. */
  copyRich?: (content: MarkdownClipboardContent) => Promise<boolean>;
  /** Surfaces an actionable, non-fatal failure notice. */
  onNotice?: (message: string) => void;
}

export interface MarkdownHostProviderProps {
  readonly value?: MarkdownHostValue;
  readonly children: ReactNode;
}

const DEFAULT_HOST: MarkdownHostValue = {
  openExternalUrl: openWithPlatform,
  copyPlainText: writeMessageClipboard,
  copyRich: (content) => writeClipboardContent(content, getDefaultMarkdownClipboardEnvironment()),
};

const MarkdownHostContext = createContext<MarkdownHostValue>(DEFAULT_HOST);

export function MarkdownHostProvider({ value, children }: MarkdownHostProviderProps) {
  const resolved = useMemo<MarkdownHostValue>(
    () => ({
      ...DEFAULT_HOST,
      ...value,
      // A nested provider that only overrides one seam still keeps the safe default for others.
      openExternalUrl:
        value?.openExternalUrl === undefined
          ? openWithPlatform
          : (url) => {
              const safe = safeHttpUrl(url);
              if (!safe) return;
              return value.openExternalUrl?.(safe);
            },
    }),
    [value],
  );
  return <MarkdownHostContext.Provider value={resolved}>{children}</MarkdownHostContext.Provider>;
}

export function useMarkdownHost(): MarkdownHostValue {
  return useContext(MarkdownHostContext);
}
export { safeHttpUrl } from './file-links';
