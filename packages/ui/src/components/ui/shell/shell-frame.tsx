// New file (not derived from Paseo): responsive three-region shell frame.

import { createContext, useContext, useRef, useMemo, type ReactNode, type RefObject } from 'react';
import { View, type ViewStyle } from 'react-native';

import { useLayout } from '../../../environment';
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

/** Only controls inside the main workspace are eligible to receive focus after dismissal. */
export function useShellOpeners() {
  return useContext(OpenerContext);
}

function overlayWidth(metric: number, viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return metric;
  return Math.min(metric, viewportWidth);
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
  const sidebarWidth =
    sidebarPresentation === 'docked'
      ? shell.sidebarWidth
      : overlayWidth(shellMetrics.sidebarWidth, layout.width);
  const contextWidth =
    contextPresentation === 'docked'
      ? shell.contextWidth
      : overlayWidth(shellMetrics.contextWidth, layout.width);

  return (
    <View className="flex-1 flex-row bg-surface0" style={frameStyle}>
      <RegionSlot
        presentation={sidebarPresentation}
        openerRef={sidebarRef}
        side="left"
        width={sidebarWidth}
        overlayTitle="Sessions and navigation"
        onDismiss={onCloseSidebar}
      >
        <View role="navigation" aria-label="Sessions and navigation" style={CENTER_STYLE}>
          {sidebar}
        </View>
      </RegionSlot>
      <View
        role="main"
        aria-label="Workspace"
        style={CENTER_STYLE}
        accessibilityElementsHidden={shell.overlay !== null}
        importantForAccessibility={shell.overlay ? 'no-hide-descendants' : 'auto'}
      >
        <OpenerContext.Provider value={openers}>{children}</OpenerContext.Provider>
      </View>
      <RegionSlot
        presentation={contextPresentation}
        openerRef={contextRef}
        side="right"
        width={contextWidth}
        overlayTitle="Context"
        onDismiss={onCloseContext}
      >
        <View role="complementary" aria-label="Context" style={CENTER_STYLE}>
          {context}
        </View>
      </RegionSlot>
    </View>
  );
}
