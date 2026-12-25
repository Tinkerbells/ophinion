import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { PracticeConnection } from './connection';
import { PracticeModel } from './model';

const PracticeContext = createContext<PracticeModel | null>(null);

export function PracticeProvider({ children }: { readonly children: ReactNode }) {
  const [model] = useState(() => new PracticeModel(new PracticeConnection()));
  useEffect(() => {
    model.start();
    return () => {
      model.dispose();
      model.connection.dispose();
    };
  }, [model]);
  return <PracticeContext.Provider value={model}>{children}</PracticeContext.Provider>;
}

export function usePracticeModel(): PracticeModel {
  const model = useContext(PracticeContext);
  if (!model) throw new Error('usePracticeModel must be used inside PracticeProvider');
  return model;
}
