// New file (not derived from Paseo): one learning connection shared by learning destinations.
// It borrows the shell-owned desktop host when present and otherwise keeps the explicit
// session-only endpoint/token connection.

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { PracticeConnection } from '../practice/connection';
import { useShellDesktopConnection } from '../shell/context';

const LearningConnectionContext = createContext<PracticeConnection | null>(null);

export function LearningConnectionProvider({ children }: { readonly children: ReactNode }) {
  const desktop = useShellDesktopConnection();
  const [connection] = useState(() => new PracticeConnection({ sharedHost: desktop }));

  useEffect(() => {
    connection.startShared();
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
