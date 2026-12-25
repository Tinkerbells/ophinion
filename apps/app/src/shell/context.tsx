// New file (not derived from Paseo): app-local MobX shell model context.

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { DesktopBootstrap } from './desktop-bootstrap';
import { ShellModel } from './model';
import type { WorkspaceSource } from './workspace-source';

const ShellContext = createContext<ShellModel | null>(null);

export interface ShellProviderProps {
  children: ReactNode;
  source?: WorkspaceSource;
  desktop?: DesktopBootstrap;
}

export function ShellProvider({ children, source, desktop: providedDesktop }: ShellProviderProps) {
  const [model] = useState(() => new ShellModel(source));
  const [desktop] = useState(() => providedDesktop ?? new DesktopBootstrap());

  useEffect(() => {
    model.setDesktopStatus(desktop.status);
    const removeStatusListener = desktop.addStatusListener((status) => {
      model.setDesktopStatus(status);
    });
    void desktop.start();
    return () => {
      removeStatusListener();
      desktop.dispose();
      model.dispose();
    };
  }, [model, desktop]);

  return <ShellContext.Provider value={model}>{children}</ShellContext.Provider>;
}

export function useShellModel(): ShellModel {
  const model = useContext(ShellContext);
  if (model === null) throw new Error('useShellModel must be used inside ShellProvider');
  return model;
}
