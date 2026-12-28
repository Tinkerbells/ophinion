// Chat, Graph and Settings share one authenticated host per window.

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { PracticeConnection } from '../practice/connection';
import { useLlmModel } from '../llm/provider';
import { reaction } from 'mobx';
import { useShellDesktopConnection, useShellModel } from '../shell/context';

const LearningConnectionContext = createContext<PracticeConnection | null>(null);

export function LearningConnectionProvider({ children }: { readonly children: ReactNode }) {
  const desktop = useShellDesktopConnection();
  const shell = useShellModel();
  const llm = useLlmModel();
  const owner = llm.connection;
  const [connection] = useState(
    () => new PracticeConnection(desktop.isDesktop ? { sharedHost: desktop } : { direct: owner }),
  );

  useEffect(() => {
    owner.canChangeConnection = () => connection.canChangeConnection;
    shell.setStudyLearning(connection);
    connection.startShared();
    const stop = reaction(
      () =>
        [llm.daemonId ?? owner.scopeKey ?? undefined, llm.connected, llm.connectionStatus] as const,
      ([identity, connected, status], previous) => {
        if (connected || identity || (status === 'disconnected' && previous?.[0])) {
          shell.syncStudyConnection(identity, connected);
        }
      },
      { fireImmediately: true },
    );
    return () => {
      stop();
      shell.setStudyLearning(null);
      owner.canChangeConnection = undefined;
      connection.dispose();
    };
  }, [connection, owner, shell, llm]);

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
