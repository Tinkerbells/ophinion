/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';
import { resolveShellLayout } from './layout';

describe('resolveShellLayout', () => {
  it('uses compact overlay regions below 600 units', () => {
    expect(
      resolveShellLayout({ width: 599, sidebarOpen: true, contextRequested: false }),
    ).toMatchObject({
      compact: true,
      sidebar: 'overlay',
      context: 'hidden',
      overlay: 'sidebar',
      centerWidth: 599,
    });
    expect(
      resolveShellLayout({ width: 420, sidebarOpen: false, contextRequested: true }),
    ).toMatchObject({
      compact: true,
      sidebar: 'hidden',
      context: 'overlay',
      overlay: 'context',
      centerWidth: 420,
    });
  });

  it('docks the sidebar at 600 and keeps the center width', () => {
    const layout = resolveShellLayout({ width: 600, sidebarOpen: true, contextRequested: false });
    expect(layout).toMatchObject({
      compact: false,
      sidebar: 'docked',
      context: 'hidden',
      sidebarWidth: 288,
      contextWidth: 0,
      centerWidth: 312,
    });
  });

  it('docks the context only when the center keeps 480 units', () => {
    expect(
      resolveShellLayout({ width: 1088, sidebarOpen: true, contextRequested: true }),
    ).toMatchObject({
      sidebar: 'docked',
      context: 'docked',
      sidebarWidth: 288,
      contextWidth: 320,
      centerWidth: 480,
    });
    expect(
      resolveShellLayout({ width: 1087, sidebarOpen: true, contextRequested: true }),
    ).toMatchObject({
      sidebar: 'docked',
      context: 'overlay',
      overlay: 'context',
      contextWidth: 0,
      centerWidth: 799,
    });
    expect(
      resolveShellLayout({ width: 800, sidebarOpen: false, contextRequested: true }),
    ).toMatchObject({ sidebar: 'hidden', context: 'docked', centerWidth: 480 });
  });

  it('treats unknown width as compact and clamps negative width', () => {
    expect(
      resolveShellLayout({
        width: Number.NaN,
        sidebarOpen: true,
        contextRequested: true,
        overlay: 'context',
      }),
    ).toMatchObject({
      compact: true,
      overlay: 'context',
      centerWidth: 0,
    });
    expect(
      resolveShellLayout({ width: -1, sidebarOpen: false, contextRequested: false }),
    ).toMatchObject({ compact: true, centerWidth: 0 });
  });

  it('honours an explicit compact overlay and ignores stale overlay choices', () => {
    expect(
      resolveShellLayout({
        width: 500,
        sidebarOpen: true,
        contextRequested: true,
        overlay: 'context',
      }),
    ).toMatchObject({ overlay: 'context' });
    expect(
      resolveShellLayout({
        width: 500,
        sidebarOpen: false,
        contextRequested: false,
        overlay: 'sidebar',
      }),
    ).toMatchObject({ overlay: null });
  });
});
