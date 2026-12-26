/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';

export interface AdaptiveModalSheetProps {
  open: boolean;
  /** Wide split dialog. The detail pane owns scrolling. */
  sidebar?: ReactNode;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** False keeps the sheet open: close button, backdrop, drag, and Escape all do nothing. */
  dismissible?: boolean;
  /** Compact detents as percentages of the available height. Defaults to 65% and 90%. */
  snapPoints?: readonly string[];
}
