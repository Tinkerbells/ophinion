/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/theme.ts (semantic theme variables and resolution).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { Colors } from '../tokens';
import { COLOR_ROLES } from '../tokens/validate';

export type ThemeVariables = Record<`--${string}`, string>;

/** Maps every semantic role to a NativeWind CSS variable holding its full hex value. */
export function themeVariables(colors: Colors): ThemeVariables {
  const variables: ThemeVariables = {};
  for (const role of COLOR_ROLES) {
    variables[`--${role}`] = colors[role];
  }
  return variables;
}
