/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/components/markdown/image-decoding.ts
 * Modifications: Ophinion package paths responsive to the shared UI layer and branding.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

type ImageDecoder = (
  uri: string,
  success: (width: number, height: number) => void,
  failure: (error: unknown) => void,
) => void;

export function decodeMarkdownImage(uri: string, decode: ImageDecoder): Promise<true> {
  return new Promise((resolve, reject) => {
    decode(
      uri,
      (width, height) => {
        if (width > 0 && height > 0) resolve(true);
        else reject(new Error('Image has no decodable dimensions'));
      },
      reject,
    );
  });
}

interface MarkdownImageLoadState {
  canAcquire: boolean;
  url: string | undefined;
  acquisitionFailed: boolean;
  decodeFailed: boolean;
  decoded: boolean;
}

export function getMarkdownImageStatus(
  state: MarkdownImageLoadState,
): 'pending' | 'ready' | 'unavailable' {
  const cannotResolve = !state.canAcquire && state.url === undefined;
  if (cannotResolve || state.acquisitionFailed || state.decodeFailed) return 'unavailable';
  return state.decoded ? 'ready' : 'pending';
}
