// New file (not derived from Paseo): app-local MobX shell model context and LLM wiring.

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { reaction } from 'mobx';
import { learningWidgetRegistry } from '@ophinion/ui';

import { createAsyncKeyValueStorage } from '../llm/async-storage';
import { DaemonChatWorkspaceSource } from '../llm/chat-source';
import { createLlmConnectionModel } from '../llm/model';
import { LlmModelProvider } from '../llm/provider';
import type { SharedHostSource } from '../learning/connection-source';
import { DesktopBootstrap } from './desktop-bootstrap';
import { learningWidgets } from './learning-widgets';
import { ShellModel } from './model';
import { LanguageProvider } from './language-provider';
import type { WorkspaceSource } from './workspace-source';

interface ShellContextValue {
  readonly model: ShellModel;
  readonly desktop: SharedHostSource;
}

const ShellContext = createContext<ShellContextValue | null>(null);

export interface ShellProviderProps {
  children: ReactNode;
  source?: WorkspaceSource;
  desktop?: DesktopBootstrap;
}

export function ShellProvider({ children, source, desktop: providedDesktop }: ShellProviderProps) {
  const [desktop] = useState(() => providedDesktop ?? new DesktopBootstrap());
  const [llm] = useState(() =>
    createLlmConnectionModel(desktop, {
      storage: createAsyncKeyValueStorage(),
    }),
  );
  const [model] = useState(
    () => new ShellModel(source ?? new DaemonChatWorkspaceSource(llm.model)),
  );

  const value = useMemo(() => ({ model, desktop }), [model, desktop]);

  useEffect(() => {
    model.start();
    const stopWidgets = learningWidgetRegistry.subscribe(() => learningWidgets.catalogChanged());
    model.setDesktopStatus(desktop.status);
    const removeStatusListener = desktop.addStatusListener((status) => {
      model.setDesktopStatus(status);
    });
    void desktop.start();
    llm.model.start();
    const stopCatalog = reaction(
      () => llm.model.modelOptions,
      (options) => {
        if (model.usesLlmModelCatalog) model.updateModelCatalog(options);
      },
      { fireImmediately: true },
    );
    const stopTutorProviderTools = reaction(
      () =>
        llm.model.providers
          .map(
            (view) =>
              `${view.configId}:${view.config.tools.enabled}:${view.status}:${view.checkedAt}:${view.catalog.stale}`,
          )
          .join('|'),
      (signature, previous) => {
        if (previous !== undefined && signature !== previous) model.invalidateTutorAccess();
      },
    );
    return () => {
      stopWidgets();
      stopTutorProviderTools();
      stopCatalog();
      removeStatusListener();
      llm.model.dispose();
      desktop.dispose();
      model.dispose();
    };
  }, [model, desktop, llm]);

  return (
    <ShellContext.Provider value={value}>
      <LanguageProvider>
        <LlmModelProvider model={llm.model}>{children}</LlmModelProvider>
      </LanguageProvider>
    </ShellContext.Provider>
  );
}

export function useShellModel(): ShellModel {
  const context = useContext(ShellContext);
  if (context === null) throw new Error('useShellModel must be used inside ShellProvider');
  return context.model;
}

export function useShellDesktopConnection(): SharedHostSource {
  const context = useContext(ShellContext);
  if (context === null) {
    throw new Error('useShellDesktopConnection must be used inside ShellProvider');
  }
  return context.desktop;
}
