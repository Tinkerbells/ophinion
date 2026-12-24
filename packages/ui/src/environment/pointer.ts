// Copyright 2025-present Mohamed Boudra.
// Modifications Copyright 2026 Ophinion contributors.
// Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
// commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
// Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.

import { createConstantPointerSource } from './pointer-source';

// Native builds are touch-primary; Metro resolves pointer.web.ts on web.
export const defaultPointerSource = createConstantPointerSource('coarse');
