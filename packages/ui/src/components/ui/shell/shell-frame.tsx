/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream files:
 * - packages/app/src/screens/workspace/shell/workspace-shell.tsx (workspace container)
 * - packages/app/src/screens/workspace/shell/workspace-center-column.tsx (stable center topology)
 * - packages/app/src/screens/workspace/shell/panel-surface.tsx (three-pane row)
 * - packages/app/src/shell-layout/region-slot.tsx (persistent region host)
 * Modifications: Ophinion shell slots, compact overlay ownership, conversation column context and
 * NativeWind 4 classes; no floating panel portals, tabs, drag scopes or explorer pane.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { createContext, useContext, useRef, useMemo, type ReactNode, type RefObject } from 'react';
import { View, type ViewStyle } from 'react-native';

import { useLayout } from '../../../environment';
import { useMessages } from '../../../messages';
import { shellMetrics } from '../../../tokens';
import { RegionSlot } from './region-slot';
import { resolveShellLayout, type ShellOverlay } from './layout';

export interface ShellFrameProps {
  sidebarOpen: boolean;
  contextRequested?: boolean;
  overlay?: ShellOverlay;
  sidebar: ReactNode;
  context?: ReactNode;
  children: ReactNode;
  onCloseSidebar: () => void;
  onCloseContext: () => void;
}

const CENTER_STYLE: ViewStyle = { flex: 1, minWidth: 0, minHeight: 0 };

interface ShellOpeners {
  sidebar: RefObject<View | null>;
  context: RefObject<View | null>;
}

const OpenerContext = createContext<ShellOpeners | null>(null);
const ConversationWidthContext = createContext<number | null>(null);

/** Only controls inside the main workspace are eligible to receive focus after dismissal. */
export function useShellOpeners() {
  return useContext(OpenerContext);
}

/** Centered conversation column width resolved once by the enclosing shell frame. */
export function useShellConversationWidth(): number | null {
  return useContext(ConversationWidthContext);
}

/** Resolves the responsive shell once and mounts all three regions persistently. */
export function ShellFrame({
  sidebarOpen,
  contextRequested = false,
  overlay,
  sidebar,
  context,
  children,
  onCloseSidebar,
  onCloseContext,
}: ShellFrameProps) {
  const layout = useLayout();
  const t = useMessages();
  const sidebarRef = useRef<View>(null);
  const contextRef = useRef<View>(null);
  const openers = useMemo(() => ({ sidebar: sidebarRef, context: contextRef }), []);
  const shell = resolveShellLayout({
    width: layout.width,
    sidebarOpen,
    contextRequested,
    overlay,
  });

  const frameStyle = {
    minHeight: 0,
    paddingTop: layout.insets.top,
    paddingBottom: layout.insets.bottom + layout.keyboardInset,
    paddingLeft: layout.insets.left,
    paddingRight: layout.insets.right,
  };
  const sidebarPresentation =
    shell.sidebar === 'overlay' && shell.overlay !== 'sidebar' ? 'hidden' : shell.sidebar;
  const contextPresentation =
    shell.context === 'overlay' && shell.overlay !== 'context' ? 'hidden' : shell.context;
  const sidebarWidth = shell.compact
    ? layout.width
    : shell.sidebarWidth || shellMetrics.sidebarWidth;
  const contextWidth = shell.compact
    ? layout.width
    : shell.contextWidth || shellMetrics.contextWidth;

  return (
    <View className="flex-1 flex-row items-stretch bg-surface0" style={frameStyle}>
      <RegionSlot
        presentation={sidebarPresentation}
        openerRef={sidebarRef}
        side="left"
        width={sidebarWidth}
        overlayTitle={t('shellNav')}
        onDismiss={onCloseSidebar}
      >
        <View role="navigation" aria-label={t('shellNav')} style={CENTER_STYLE}>
          {sidebar}
        </View>
      </RegionSlot>
      <View
        role="main"
        aria-label={t('shellWorkspace')}
        style={CENTER_STYLE}
        accessibilityElementsHidden={shell.overlay !== null}
        importantForAccessibility={shell.overlay ? 'no-hide-descendants' : 'auto'}
      >
        <ConversationWidthContext.Provider value={shell.conversationWidth}>
          <OpenerContext.Provider value={openers}>{children}</OpenerContext.Provider>
        </ConversationWidthContext.Provider>
      </View>
      <RegionSlot
        presentation={contextPresentation}
        openerRef={contextRef}
        side="right"
        width={contextWidth}
        overlayTitle={t('shellContext')}
        onDismiss={onCloseContext}
      >
        <View role="complementary" aria-label={t('shellContext')} style={CENTER_STYLE}>
          {context}
        </View>
      </RegionSlot>
    </View>
  );
}
