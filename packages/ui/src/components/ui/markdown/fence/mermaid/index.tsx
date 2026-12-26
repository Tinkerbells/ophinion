/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/index.tsx
 * Modifications: Ophinion Mermaid host without Unistyles style mapping.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { CodeFenceRenderer } from '../registry';
import { MermaidFenceHost } from './host';

export const mermaidCodeFenceRenderer: CodeFenceRenderer = {
  languages: ['mermaid'],
  priority: 'builtin',
  render: ({ code, phase }) => <MermaidFenceHost code={code} phase={phase} />,
};
