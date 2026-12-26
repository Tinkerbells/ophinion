/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Modifications: Ophinion highlight package name and shared UI relative paths.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { HighlightEngine } from './highlight-cache';

export async function loadHighlightEngine(): Promise<HighlightEngine> {
  const engine = await import('@ophinion/highlight');
  // A browser only compiles the WebAssembly engine asynchronously.
  await engine.ensureHighlightReady();
  return engine;
}
