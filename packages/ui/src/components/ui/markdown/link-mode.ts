/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/components/markdown/link-mode.ts
 * Modifications: Ophinion package paths responsive to the shared UI layer and branding.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { createContext } from 'react';
import type { LinkPressEvent } from 'react-native-enriched-markdown';

/**
 * How a Web link is presented: an address the browser can follow, a press with no address to
 * navigate to, or plain text that does nothing yet or ever.
 */
export type LinkMode = 'navigate' | 'press' | 'inert';

export const LinkModeContext = createContext<(link: LinkPressEvent) => LinkMode>(() => 'navigate');
