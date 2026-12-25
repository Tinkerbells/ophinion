/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/utils/copy-to-clipboard.ts (expo-clipboard text write)
 * - packages/app/src/components/ui/copy-icon-button.tsx (failed-write result)
 * Modifications: returns the platform write result so callers confirm only a real clipboard write
 * on web and native, instead of assuming success after awaiting.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import * as Clipboard from 'expo-clipboard';

/** Writes plain text on web and native; resolves false when the platform rejects the write. */
export async function writeMessageClipboard(text: string): Promise<boolean> {
  try {
    return await Clipboard.setStringAsync(text);
  } catch {
    return false;
  }
}
