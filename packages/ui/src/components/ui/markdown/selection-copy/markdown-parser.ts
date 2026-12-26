/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/utils/assistant-markdown-parser.ts
 * Modifications: Ophinion package paths, branding attributes and workspace selection hooks.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type MarkdownIt from 'markdown-it';
import { createMarkdownParser } from '../utils/markdown-parser';

export function createAssistantMarkdownParser(): MarkdownIt {
  const parser = createMarkdownParser({ linkify: true });
  const defaultValidateLink = parser.validateLink.bind(parser);

  // Rich clipboard HTML preserves workspace file links.
  parser.validateLink = (url: string) =>
    url.trim().toLowerCase().startsWith('file://') || defaultValidateLink(url);

  return parser;
}
