// New file (not derived from Paseo): one session-only learning connection shared by learning
// destinations. Creates the connection once and disposes it on unmount.

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { PracticeConnection } from '../practice/connection';

const LearningConnectionContext = createContext<PracticeConnection | null>(null);

export function LearningConnectionProvider({ children }: { readonly children: ReactNode }) {
  const [connection] = useState(() => new PracticeConnection());

  useEffect(() => {
    return () => {
      connection.dispose();
    };
  }, [connection]);

  return (
    <LearningConnectionContext.Provider value={connection}>
      {children}
    </LearningConnectionContext.Provider>
  );
}

export function useLearningConnection(): PracticeConnection {
  const connection = useContext(LearningConnectionContext);
  if (connection === null) {
    throw new Error('useLearningConnection must be used inside LearningConnectionProvider');
  }
  return connection;
}
