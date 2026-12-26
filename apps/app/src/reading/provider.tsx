// New file (not derived from Paseo): session reading preferences context and live theme host.

import { createContext, useContext, useState, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import { ThemeProvider, FontContext } from '@ophinion/ui';

import { ReadingModel } from './model';

const ReadingContext = createContext<ReadingModel | null>(null);

export function ReadingProvider({ children }: { readonly children: ReactNode }) {
  const [model] = useState(() => new ReadingModel());
  return <ReadingContext.Provider value={model}>{children}</ReadingContext.Provider>;
}

export function useReadingModel(): ReadingModel {
  const model = useContext(ReadingContext);
  if (model === null) {
    throw new Error('useReadingModel must be used inside ReadingProvider');
  }
  return model;
}

/** Applies the previewed session appearance to every surface, including detached overlays. */
export const ReadingThemeHost = observer(function ReadingThemeHost({
  children,
}: {
  readonly children: ReactNode;
}) {
  const model = useReadingModel();
  const appearance = model.preview.appearance;
  return (
    <FontContext.Provider value={model.fonts}>
      <ThemeProvider appearance={appearance} lightTheme={model.lightTheme}>
        {children}
      </ThemeProvider>
    </FontContext.Provider>
  );
});
