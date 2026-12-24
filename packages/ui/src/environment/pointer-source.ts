// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { resolvePrimaryPointer, type PrimaryPointer } from './model';

export const FINE_PRIMARY_POINTER_QUERY = '(pointer: fine)';
export const COARSE_PRIMARY_POINTER_QUERY = '(pointer: coarse)';

export interface MediaQueryLike {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: () => void): void;
  removeEventListener?(type: 'change', listener: () => void): void;
}

export type MatchMedia = (query: string) => MediaQueryLike | null;

export interface PointerSource {
  getSnapshot(): PrimaryPointer;
  subscribe(onChange: () => void): () => void;
}

export function createConstantPointerSource(pointer: PrimaryPointer): PointerSource {
  return {
    getSnapshot: () => pointer,
    subscribe: () => () => {},
  };
}

export function createPointerSource(matchMedia: MatchMedia | null): PointerSource {
  const fineQuery = matchMedia?.(FINE_PRIMARY_POINTER_QUERY) ?? null;
  const coarseQuery = matchMedia?.(COARSE_PRIMARY_POINTER_QUERY) ?? null;

  return {
    getSnapshot: () =>
      resolvePrimaryPointer(fineQuery?.matches ?? false, coarseQuery?.matches ?? false),
    subscribe(onChange) {
      fineQuery?.addEventListener?.('change', onChange);
      coarseQuery?.addEventListener?.('change', onChange);
      return () => {
        fineQuery?.removeEventListener?.('change', onChange);
        coarseQuery?.removeEventListener?.('change', onChange);
      };
    },
  };
}
