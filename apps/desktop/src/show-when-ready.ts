/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/window/show-when-ready.ts (reveal a hidden window once loaded).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

interface ReadyToShowWindow {
  once(event: 'ready-to-show', listener: () => void): unknown;
  webContents: {
    once(event: 'did-finish-load', listener: () => void): unknown;
  };
  show(): void;
  isDestroyed(): boolean;
}

export function showWindowWhenReady(
  win: ReadyToShowWindow,
  options: { showOnLoad: boolean },
): void {
  let shown = false;
  const show = (): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };

  win.once('ready-to-show', show);
  // On Linux a hidden window can wait for compositor frames until shown; loading the document
  // is sufficient to reveal it without depending on a frame.
  if (options.showOnLoad) win.webContents.once('did-finish-load', show);
}
