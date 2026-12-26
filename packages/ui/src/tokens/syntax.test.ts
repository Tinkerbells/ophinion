import { describe, expect, it } from 'vitest';

import { contrastRatio } from './contrast';
import { dark, light, paper } from './index';
import { SYNTAX_ROLE_TOKENS, syntaxColors } from './syntax';

const palettes = [
  ['light', light],
  ['dark', dark],
  ['paper', paper],
] as const;

describe('syntax color roles', () => {
  it.each(palettes)(
    '%s defines every syntax role with readable contrast on code surface',
    (_, palette) => {
      const syntax = syntaxColors(palette);
      for (const role of Object.keys(SYNTAX_ROLE_TOKENS)) {
        expect(syntax[role as keyof typeof syntax]).toBe(
          palette[SYNTAX_ROLE_TOKENS[role as keyof typeof SYNTAX_ROLE_TOKENS]],
        );
        expect(
          contrastRatio(syntax[role as keyof typeof syntax], palette.surface2),
          `${role} on surface2`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});
