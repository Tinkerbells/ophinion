/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/shell-layout/solver.test.ts (placement and width scenarios)
 * Modifications: Ophinion shell metrics, compact overlay priority and conversation column cap.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_GUTTER,
  CONVERSATION_MAX_WIDTH,
  resolveConversationColumnWidth,
  resolveShellLayout,
} from './layout';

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
      sidebarWidth: 200,
      contextWidth: 0,
      centerWidth: 400,
    });
  });

  it('shrinks the context pane to 240 before covering the workspace', () => {
    const panes = { sidebarOpen: true, contextRequested: true };
    expect(resolveShellLayout({ ...panes, width: 1000 })).toMatchObject({
      sidebarWidth: 320,
      contextWidth: 320,
      centerWidth: 360,
    });
    expect(resolveShellLayout({ ...panes, width: 920 })).toMatchObject({
      context: 'docked',
      contextWidth: 240,
      centerWidth: 360,
    });
    expect(resolveShellLayout({ ...panes, width: 919 })).toMatchObject({
      context: 'overlay',
      overlay: 'context',
      contextWidth: 0,
      centerWidth: 599,
    });
    expect(
      resolveShellLayout({ width: 600, sidebarOpen: false, contextRequested: true }),
    ).toMatchObject({
      sidebar: 'hidden',
      context: 'docked',
      contextWidth: 240,
      centerWidth: 360,
    });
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

  it('caps the conversation column at 860 units after both gutters', () => {
    expect(CONVERSATION_MAX_WIDTH).toBe(860);
    expect(CONVERSATION_GUTTER).toBe(16);
    expect(resolveConversationColumnWidth(1280)).toBe(860);
    expect(resolveConversationColumnWidth(892)).toBe(860);
    expect(resolveConversationColumnWidth(891)).toBe(859);
    expect(resolveConversationColumnWidth(600)).toBe(568);
    expect(resolveConversationColumnWidth(320)).toBe(288);
    expect(resolveConversationColumnWidth(20)).toBe(0);
    expect(resolveConversationColumnWidth(Number.NaN)).toBe(0);
    expect(resolveConversationColumnWidth(-100)).toBe(0);
  });

  it('derives the conversation width from the remaining center pane', () => {
    expect(
      resolveShellLayout({ width: 600, sidebarOpen: true, contextRequested: false })
        .conversationWidth,
    ).toBe(368);
    expect(
      resolveShellLayout({ width: 1088, sidebarOpen: true, contextRequested: true })
        .conversationWidth,
    ).toBe(416);
    expect(
      resolveShellLayout({ width: 1600, sidebarOpen: true, contextRequested: true })
        .conversationWidth,
    ).toBe(860);
    expect(
      resolveShellLayout({ width: 599, sidebarOpen: true, contextRequested: false })
        .conversationWidth,
    ).toBe(567);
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
