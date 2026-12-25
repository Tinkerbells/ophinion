// New file (not derived from Paseo): lets the composer share its configuration action with the
// model picker it hosts, so blocked sending shows one explanation and one action.

import { createContext, useContext } from 'react';

export interface ComposerConfiguration {
  readonly onConfigure?: () => void;
}

export const ComposerConfigurationContext = createContext<ComposerConfiguration | null>(null);

export function useComposerConfiguration(): ComposerConfiguration | null {
  return useContext(ComposerConfigurationContext);
}
