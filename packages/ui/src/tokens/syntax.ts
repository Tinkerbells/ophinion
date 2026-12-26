// Semantic syntax-highlighting role map for rendered code blocks. Every role resolves to an
// existing contrast-validated semantic color, so syntax colors follow appearance changes with the
// rest of the design system and never introduce palette literals.

import type { HighlightStyle } from '@ophinion/highlight/themes';
import type { Colors } from './index.ts';

export const SYNTAX_ROLE_TOKENS: Record<HighlightStyle, keyof Colors> = {
  keyword: 'accent',
  comment: 'foregroundMuted',
  string: 'statusSuccess',
  number: 'statusWarning',
  literal: 'statusWarning',
  function: 'accent',
  definition: 'accent',
  class: 'accent',
  type: 'statusSuccess',
  tag: 'accent',
  attribute: 'statusWarning',
  property: 'foreground',
  variable: 'foreground',
  operator: 'foregroundMuted',
  punctuation: 'foregroundMuted',
  regexp: 'statusSuccess',
  escape: 'statusWarning',
  meta: 'foregroundMuted',
  heading: 'accent',
  link: 'accent',
  diffAddition: 'statusSuccess',
  diffDeletion: 'statusDanger',
};

export type SyntaxColors = Record<HighlightStyle, string>;

export function syntaxColors(colors: Colors): SyntaxColors {
  const resolved = {} as SyntaxColors;
  for (const role of Object.keys(SYNTAX_ROLE_TOKENS) as HighlightStyle[]) {
    resolved[role] = colors[SYNTAX_ROLE_TOKENS[role]];
  }
  return resolved;
}
