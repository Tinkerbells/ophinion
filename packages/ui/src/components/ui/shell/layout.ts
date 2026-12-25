/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/shell-layout/solver.ts (region placement and width allocation)
 * - packages/app/src/shell-layout/viewport-model.ts (compact viewport boundary)
 * - packages/app/src/components/explorer-sidebar-layout.ts (trailing width constraints)
 * Modifications: keep the leading pane docked when requested, explicit compact priority and the shared
 * 860-unit conversation column cap; no desktop divisions, focus mode or resizable panes.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { metrics, shellMetrics, spacing } from '../../../tokens';

export type ShellOverlay = 'sidebar' | 'context' | null;
export type ShellRegionPresentation = 'hidden' | 'docked' | 'overlay';

export const CONVERSATION_MAX_WIDTH = 860;
export const CONVERSATION_GUTTER = spacing[4];

export interface ShellLayoutInput {
  readonly width: number;
  readonly sidebarOpen: boolean;
  readonly contextRequested: boolean;
  readonly overlay?: ShellOverlay;
}

export interface ShellLayout {
  readonly compact: boolean;
  readonly sidebar: ShellRegionPresentation;
  readonly context: ShellRegionPresentation;
  readonly overlay: ShellOverlay;
  readonly sidebarWidth: number;
  readonly contextWidth: number;
  readonly centerWidth: number;
  readonly conversationWidth: number;
}

function safeWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 0;
}

/**
 * The conversation and composer share one centered column: the lesser of 860 units and the
 * remaining pane width after both horizontal gutters.
 */
export function resolveConversationColumnWidth(paneWidth: number): number {
  const available = Math.max(0, safeWidth(paneWidth) - CONVERSATION_GUTTER * 2);
  return Math.min(CONVERSATION_MAX_WIDTH, available);
}

/**
 * Resolves the three shell regions from the available width. Docked regions subtract their
 * metrics from the center; the context pane overlays instead of squeezing the center below the
 * minimum readable workspace width.
 */
function resolveCompactLayout(input: ShellLayoutInput, width: number): ShellLayout {
  let overlay: ShellOverlay = null;
  if (input.overlay === 'sidebar' && input.sidebarOpen) overlay = 'sidebar';
  else if (input.overlay === 'context' && input.contextRequested) overlay = 'context';
  else if (input.contextRequested) overlay = 'context';
  else if (input.sidebarOpen) overlay = 'sidebar';

  return {
    compact: true,
    sidebar: input.sidebarOpen ? 'overlay' : 'hidden',
    context: input.contextRequested ? 'overlay' : 'hidden',
    overlay,
    sidebarWidth: 0,
    contextWidth: 0,
    centerWidth: width,
    conversationWidth: resolveConversationColumnWidth(width),
  };
}

function resolveWideLayout(input: ShellLayoutInput, width: number): ShellLayout {
  const sidebar: ShellRegionPresentation = input.sidebarOpen ? 'docked' : 'hidden';
  const sidebarWidth = input.sidebarOpen
    ? Math.max(
        shellMetrics.minSidebarWidth,
        Math.min(shellMetrics.sidebarWidth, width - shellMetrics.minCenterWidth),
      )
    : 0;
  const availableForContext = width - sidebarWidth - shellMetrics.minWorkspaceBodyWidth;
  const contextCanDock = availableForContext >= shellMetrics.minContextWidth;

  let context: ShellRegionPresentation = 'hidden';
  let contextWidth = 0;
  let overlay: ShellOverlay = null;
  if (input.contextRequested && contextCanDock) {
    context = 'docked';
    contextWidth = Math.min(shellMetrics.contextWidth, availableForContext);
  } else if (input.contextRequested) {
    context = 'overlay';
    overlay = 'context';
  }

  const centerWidth = Math.max(0, width - sidebarWidth - contextWidth);
  return {
    compact: false,
    sidebar,
    context,
    overlay,
    sidebarWidth,
    contextWidth,
    centerWidth,
    conversationWidth: resolveConversationColumnWidth(centerWidth),
  };
}

export function resolveShellLayout(input: ShellLayoutInput): ShellLayout {
  const width = safeWidth(input.width);
  if (width < metrics.compactBreakpoint) return resolveCompactLayout(input, width);
  return resolveWideLayout(input, width);
}
