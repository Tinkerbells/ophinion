/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/images.ts
 * Modifications: simplified to the Ophinion host resolver seam: safe http(s)/data URIs render
 * directly, host-specific file resolution goes through an optional callback, and all other
 * sources fall back to alt text instead of reading host storage.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useId, useMemo, useState } from 'react';

import { useMarkdownOccurrenceContext } from './occurrence-context';
import { isDirectImageUri } from './image-source-policy';
import { prepareMarkdownSource, type MarkdownDestinations } from './source';
import { useMarkdownHost, type MarkdownImageResolver } from './host';
import { isWeb } from './platform';

interface ResolvedImage {
  readonly status: 'pending' | 'ready' | 'unavailable';
  readonly url?: string;
}

export interface MarkdownImageContext {
  readonly workspaceRoot?: string;
  readonly filePath?: string;
  readonly itemTimestampMs?: number;
  readonly resolveImage?: MarkdownImageResolver;
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: {
    commandNames?: ReadonlySet<string>;
    destinations?: MarkdownDestinations;
  } = {},
  occurrence?: string,
  options?: { ephemeral?: boolean; streaming?: boolean },
) {
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const host = useMarkdownHost();
  const occurrenceKey = occurrence ?? occurrenceContext.occurrenceKey ?? ownOccurrence;
  const { commandNames, destinations = 'host' } = links;
  const httpsOnly = destinations === 'https';
  const workspaceRoot = httpsOnly ? undefined : context.workspaceRoot;
  const streaming = options?.streaming === true;
  const resolver = context.resolveImage ?? host.resolveImage;
  const prepared = useMemo(
    () =>
      prepareMarkdownSource(text, workspaceRoot, {
        supportsSvg: isWeb,
        commandNames,
        destinations,
        // Every reveal of a live reply is new text; caching them would push out settled messages.
        cache: !streaming,
      }),
    [text, workspaceRoot, commandNames, destinations, streaming],
  );
  const sources = useMemo(
    () => [...new Set(prepared.images.map((image) => image.source))],
    [prepared],
  );
  const sourcesKey = sources.join('\u0000');
  const [resolvedImages, setResolvedImages] = useState<ReadonlyMap<string, ResolvedImage>>(
    () => new Map(),
  );

  useEffect(() => {
    let cancelled = false;
    const initial = new Map<string, ResolvedImage>();
    for (const source of sources) {
      if (
        isDirectImageUri(source) &&
        !(httpsOnly && !source.toLowerCase().startsWith('https://'))
      ) {
        initial.set(source, { status: 'ready', url: source });
      } else if (!httpsOnly && resolver) {
        initial.set(source, { status: 'pending' });
      } else {
        initial.set(source, { status: 'unavailable' });
      }
    }
    setResolvedImages(initial);
    if (httpsOnly || !resolver) return undefined;

    for (const source of sources) {
      if (initial.get(source)?.status !== 'pending') continue;
      void Promise.resolve(
        resolver({
          source,
          workspaceRoot: context.workspaceRoot,
          filePath: context.filePath,
        }),
      ).then(
        (url) => {
          if (cancelled) return;
          setResolvedImages((current) => {
            const next = new Map(current);
            next.set(
              source,
              url && isDirectImageUri(url) ? { status: 'ready', url } : { status: 'unavailable' },
            );
            return next;
          });
        },
        () => {
          if (cancelled) return;
          setResolvedImages((current) => {
            const next = new Map(current);
            next.set(source, { status: 'unavailable' });
            return next;
          });
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [sourcesKey, resolver, httpsOnly, context.workspaceRoot, context.filePath, occurrenceKey]);

  const resolved = new Map<string, string>();
  const unavailable = new Set<string>();
  const pending = new Set<string>();
  for (const source of sources) {
    const state = resolvedImages.get(source);
    if (state?.status === 'ready' && state.url) resolved.set(source, state.url);
    else if (state?.status === 'pending') pending.add(source);
    else unavailable.add(source);
  }
  return {
    markdown: prepared.render(resolved, unavailable, pending),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    isBuiltInLink: prepared.isBuiltInLink,
    builtInLinkPattern: prepared.builtInLinkPattern,
    imageSources: Object.fromEntries([...resolved].map(([source, url]) => [url, source])),
  };
}
