// Pure lifecycle decisions shared by the Electron main process and its tests.

export interface WindowSnapshot {
  exists: boolean;
  isMinimized: boolean;
  isVisible: boolean;
}

export type ExistingWindowFocus = {
  kind: 'focus';
  restore: boolean;
  show: boolean;
  focus: true;
};

export type SecondInstanceDecision = ExistingWindowFocus | { kind: 'defer' };

export type ActivateDecision = ExistingWindowFocus | { kind: 'create' };

function existingWindowFocus(snapshot: WindowSnapshot | null): ExistingWindowFocus | null {
  if (!snapshot?.exists) return null;
  return {
    kind: 'focus',
    restore: snapshot.isMinimized,
    show: !snapshot.isVisible,
    focus: true,
  };
}

/** A second launch focuses the existing window; before it exists the focus is deferred. */
export function decideSecondInstance(snapshot: WindowSnapshot | null): SecondInstanceDecision {
  return existingWindowFocus(snapshot) ?? { kind: 'defer' };
}

/** Activation creates a window when none exists and otherwise restores and focuses it. */
export function decideActivate(snapshot: WindowSnapshot | null): ActivateDecision {
  return existingWindowFocus(snapshot) ?? { kind: 'create' };
}

/** Linux and Windows exit with the last window; macOS stays active until an explicit quit. */
export function decideWindowAllClosed(platform: NodeJS.Platform | string): 'quit' | 'stay' {
  return platform === 'darwin' ? 'stay' : 'quit';
}
