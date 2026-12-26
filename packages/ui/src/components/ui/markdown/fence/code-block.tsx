/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/code-block.tsx
 * Modifications: Ophinion HighlightedCodeBlock props and shared tokens replace Unistyles mapping.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { HighlightedCodeBlock } from '../highlighted-code-block';

/** The normal code block of a fence. */
export function FencedCodeBlock({ code, language }: { code: string; language: string }) {
  return <HighlightedCodeBlock code={code} language={language} />;
}
