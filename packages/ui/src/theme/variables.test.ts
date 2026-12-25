/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';

import { isHexColor } from '../tokens/contrast';
import { dark, light, paper } from '../tokens/index';
import { COLOR_ROLES } from '../tokens/validate';
import { themeVariables } from './variables';

describe('NativeWind theme variables', () => {
  it.each([
    ['light', light],
    ['dark', dark],
    ['paper', paper],
  ] as const)('%s maps every semantic role to a full-hex CSS variable', (_, colors) => {
    const variables = themeVariables(colors);
    expect(Object.keys(variables)).toEqual(COLOR_ROLES.map((role) => `--${role}`));
    for (const role of COLOR_ROLES) {
      expect(variables[`--${role}`], role).toBe(colors[role]);
      expect(isHexColor(variables[`--${role}`]), role).toBe(true);
    }
    expect(variables['--foreground']).toBe(colors.foreground);
    for (const role of [
      'sidebar',
      'sidebarHover',
      'sidebarSelected',
      'messageUser',
      'composer',
      'composerBorder',
      'interactionPressed',
    ] as const) {
      expect(variables[`--${role}`], role).toBe(colors[role]);
    }
  });
});
