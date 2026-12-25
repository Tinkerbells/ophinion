/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/components/ui/segmented-control.tsx.
 * Selection option class conventions adapted from React Native Reusables
 * (https://github.com/founded-labs/react-native-reusables),
 * commit 7df9e76c65c6f866a0865aa2697635c162d3484f:
 * packages/registry/src/nativewind/components/ui/toggle-group.tsx and radio-group.tsx.
 * Paseo portions: Apache License, Version 2.0. React Native Reusables portions:
 * Copyright (c) 2025 Founded Labs, MIT License. See THIRD_PARTY_NOTICES.md.
 */

import { cva } from 'class-variance-authority';

export const segmentedOptionVariants = cva(
  'flex-row items-center justify-center rounded-md border px-3 py-1',
  {
    variants: {
      state: {
        rest: 'border-borderControl bg-surface1',
        hover: 'border-borderControl bg-surface2',
        selected: 'border-accent bg-accentSoft',
      },
    },
    defaultVariants: {
      state: 'rest',
    },
  },
);

export const segmentedOptionTextVariants = cva('text-center text-label', {
  variants: {
    selected: {
      true: 'font-semibold text-foreground',
      false: 'text-foregroundMuted',
    },
  },
  defaultVariants: {
    selected: false,
  },
});
