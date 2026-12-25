// New file (not derived from Paseo): LLM model context for Models and chat destinations.

import { createContext, useContext, type ReactNode } from 'react';
import type { LlmSettingsModel } from './model';

const LlmModelContext = createContext<LlmSettingsModel | null>(null);

export function LlmModelProvider({
  model,
  children,
}: {
  readonly model: LlmSettingsModel;
  readonly children: ReactNode;
}) {
  return <LlmModelContext.Provider value={model}>{children}</LlmModelContext.Provider>;
}

export function useLlmModel(): LlmSettingsModel {
  const model = useContext(LlmModelContext);
  if (model === null) {
    throw new Error('useLlmModel must be used inside ShellProvider');
  }
  return model;
}
