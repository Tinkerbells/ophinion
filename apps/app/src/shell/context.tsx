// New file (not derived from Paseo): app-local MobX shell model context.

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { ShellModel } from './model';
import type { WorkspaceSource } from './workspace-source';

const ShellContext = createContext<ShellModel | null>(null);

export interface ShellProviderProps {
  children: ReactNode;
  source?: WorkspaceSource;
}

export function ShellProvider({ children, source }: ShellProviderProps) {
  const [model] = useState(() => new ShellModel(source));

  useEffect(() => () => model.dispose(), [model]);

  return <ShellContext.Provider value={model}>{children}</ShellContext.Provider>;
}

export function useShellModel(): ShellModel {
  const model = useContext(ShellContext);
  if (model === null) throw new Error('useShellModel must be used inside ShellProvider');
  return model;
}
