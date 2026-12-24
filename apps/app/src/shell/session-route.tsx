// New file (not derived from Paseo): shared route for the session workspace and session links.

import { useEffect } from 'react';
import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import {
  Alert,
  Button,
  EmptyState,
  Inline,
  LoadingState,
  ModelSelector,
  Pane,
  SessionWorkspace,
  ShellTopBar,
  Stack,
  useShellOpeners,
} from '@ophinion/ui';
import { useShellModel } from './context';

export interface SessionRouteProps {
  sessionId?: string;
}

const SessionModelSelector = observer(function SessionModelSelector({ id }: { id: string }) {
  const model = useShellModel();
  const router = useRouter();
  return (
    <ModelSelector
      models={model.modelCatalog}
      selection={model.activeModelSelection}
      onChange={(next) => model.selectModel(id, next)}
      onConfigure={() => router.navigate('/settings/models')}
      busy={model.activeBusy}
      openSignal={model.modelMenuRequest}
    />
  );
});

const ActiveWorkspace = observer(function ActiveWorkspace({ id }: { id: string }) {
  const model = useShellModel();
  const openers = useShellOpeners();
  const send = () => {
    if (model.activeSessionId === id) void model.send();
  };
  return (
    <SessionWorkspace
      title={model.activeSessionTitle ?? 'New session'}
      messages={model.activeSessionMessages}
      actions={
        <Button
          ref={openers?.context}
          variant="outline"
          size="sm"
          onPress={model.contextRequested ? model.closeContext : model.requestContext}
        >
          {model.contextRequested ? 'Hide context' : 'Context'}
        </Button>
      }
      sidebarOpen={model.sidebarOpen}
      onToggleSidebar={model.toggleSidebar}
      modelSelector={<SessionModelSelector id={id} />}
      draft={model.draftFor(id)}
      onDraftChange={(value) => model.setDraft(id, value)}
      onSend={send}
      onStop={() => model.stop(id)}
      onRetrySend={send}
      busy={model.activeBusy}
      canSend={model.canSend}
      disabledReason={model.activeBusy || model.usableModel ? model.sendDisabledReason : null}
      failureMessage={model.activeSendError}
    />
  );
});

const SessionPlaceholder = observer(function SessionPlaceholder({ missing }: { missing: boolean }) {
  const model = useShellModel();
  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title={missing ? 'Session not found' : 'Session workspace'}
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      <EmptyState
        title={missing ? 'Session not found' : 'No session selected'}
        message={
          missing
            ? 'This session is not available in this workspace. Start a new session from the sidebar.'
            : 'Open the sidebar to start a new session or choose one.'
        }
      />
    </Stack>
  );
});

export const SessionRoute = observer(function SessionRoute({ sessionId }: SessionRouteProps) {
  const model = useShellModel();
  const id = sessionId ?? model.activeSessionId;
  const summary = model.sessions.find((session) => session.id === id);
  const exists = summary !== undefined;
  useEffect(() => {
    if (sessionId !== undefined && exists && model.activeSessionId !== sessionId) {
      void model.selectSession(sessionId);
    }
  }, [model, exists, sessionId]);

  if (id === null) return <SessionPlaceholder missing={false} />;
  if (!exists && model.sessionsStatus === 'ready') return <SessionPlaceholder missing />;
  const active = model.activeSessionId === id;
  if (active && model.activeSessionStatus === 'ready') {
    return <ActiveWorkspace key={id} id={id} />;
  }
  const error = exists ? active && model.activeSessionError : model.sessionsError;
  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title={summary?.title ?? 'Session workspace'}
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      {error ? (
        <Pane padding={5}>
          <Stack gap={4}>
            <Alert title="Session unavailable" message={error} />
            <Inline gap={2}>
              <Button
                variant="outline"
                onPress={exists ? () => model.loadSession(id) : model.loadSessions}
              >
                Try again
              </Button>
            </Inline>
          </Stack>
        </Pane>
      ) : (
        <LoadingState label="Loading session" />
      )}
    </Stack>
  );
});
