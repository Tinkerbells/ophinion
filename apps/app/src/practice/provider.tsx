import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useLearningConnection } from '../learning/connection-provider';
import { PracticeModel } from './model';

const PracticeContext = createContext<PracticeModel | null>(null);

export function PracticeProvider({ children }: { readonly children: ReactNode }) {
  const connection = useLearningConnection();
  const [model] = useState(() => new PracticeModel(connection));
  useEffect(() => {
    model.start();
    return () => {
      model.dispose();
    };
  }, [model]);
  return <PracticeContext.Provider value={model}>{children}</PracticeContext.Provider>;
}

export function usePracticeModel(): PracticeModel {
  const model = useContext(PracticeContext);
  if (!model) throw new Error('usePracticeModel must be used inside PracticeProvider');
  return model;
}
