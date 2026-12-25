// New file (not derived from Paseo): shared route for the session workspace and session links.

import { useCallback, useEffect, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import PanelRight from 'lucide-react-native/icons/panel-right';
import {
  Alert,
  Button,
  IconButton,
  Inline,
  LoadingState,
  ModelSelector,
  Pane,
  SessionWorkspace,
  ShellTopBar,
  Stack,
  useShellOpeners,
  useTheme,
} from '@ophinion/ui';
import { metrics } from '@ophinion/ui/tokens';
import { SHELL_SESSION_ERROR, SHELL_SESSIONS_ERROR } from './model';
import { useLlmModel } from '../llm/provider';
import { useShellModel } from './context';

export interface SessionRouteProps {
  sessionId?: string;
}

const WorkspaceModelSelector = observer(function WorkspaceModelSelector({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const model = useShellModel();
  const llm = useLlmModel();
  const router = useRouter();
  return (
    <ModelSelector
      models={model.modelCatalog}
      selection={model.activeModelSelection}
      onChange={(next) =>
        sessionId === null ? model.selectHomeModel(next) : model.selectModel(sessionId, next)
      }
      onConfigure={() => router.navigate('/settings/models')}
      busy={model.activeBusy}
      openSignal={model.modelMenuRequest}
      contextUsedTokens={sessionId === null ? undefined : model.contextUsedTokensFor(sessionId)}
      onOpenPicker={() => void llm.openCatalog()}
    />
  );
});

const HomeWorkspace = observer(function HomeWorkspace() {
  const model = useShellModel();
  const router = useRouter();
  const openers = useShellOpeners();
  const colors = useTheme();

  async function submit(): Promise<void> {
    if (model.activeSessionId !== null) return;
    const pending = model.send();
    const id = model.activeSessionId;
    if (id !== null) router.replace(`/sessions/${id}`);
    await pending;
  }

  return (
    <SessionWorkspace
      title="Session workspace"
      messages={[]}
      actions={
        <IconButton
          ref={openers?.context}
          label={model.contextRequested ? 'Hide context' : 'Context'}
          onPress={model.contextRequested ? model.closeContext : model.requestContext}
          icon={<PanelRight size={metrics.iconSize.md} color={colors.foregroundMuted} />}
        />
      }
      sidebarOpen={model.sidebarOpen}
      onToggleSidebar={model.toggleSidebar}
      modelSelector={<WorkspaceModelSelector sessionId={null} />}
      draft={model.homeDraft}
      onDraftChange={model.setHomeDraft}
      attachments={model.activeAttachments}
      onAttachmentsChange={model.setHomeAttachments}
      onSend={submit}
      onStop={() => model.stop()}
      busy={false}
      canSend={model.canSend}
      disabledReason={model.usableModel ? model.sendDisabledReason : null}
    />
  );
});

const ActiveWorkspace = observer(function ActiveWorkspace({ id }: { id: string }) {
  const model = useShellModel();
  const router = useRouter();
  const openers = useShellOpeners();
  const colors = useTheme();
  const messages = model.activeSessionMessages;
  const streamingMessage = model.activeStreamingMessage;
  // Read expansion entries during the observer render so toggling a disclosure re-renders.
  for (const message of messages) {
    if (message.reasoning !== undefined) model.isReasoningExpanded(message.id);
  }
  if (streamingMessage?.reasoning !== undefined) {
    model.isReasoningExpanded(streamingMessage.id);
  }
  const send = () => {
    if (model.activeSessionId === id) void model.send();
  };
  const forkFromMessage = useCallback(
    (messageId: string) => {
      const forkId = model.forkSession(id, messageId);
      if (forkId === null) return;
      router.navigate(`/sessions/${forkId}`);
    },
    [id, model, router],
  );
  return (
    <SessionWorkspace
      title={model.activeSessionTitle ?? 'New session'}
      messages={messages}
      pendingMessage={model.activePendingMessage}
      streamingMessage={streamingMessage}
      isReasoningExpanded={(messageId) => model.isReasoningExpanded(messageId)}
      onToggleReasoningExpanded={model.toggleReasoningExpanded}
      actions={
        <IconButton
          ref={openers?.context}
          label={model.contextRequested ? 'Hide context' : 'Context'}
          onPress={model.contextRequested ? model.closeContext : model.requestContext}
          icon={<PanelRight size={metrics.iconSize.md} color={colors.foregroundMuted} />}
        />
      }
      sidebarOpen={model.sidebarOpen}
      onToggleSidebar={model.toggleSidebar}
      modelSelector={<WorkspaceModelSelector sessionId={id} />}
      draft={model.draftFor(id)}
      onDraftChange={(value) => model.setDraft(id, value)}
      attachments={model.attachmentsFor(id)}
      onAttachmentsChange={(items) => model.setAttachments(id, items)}
      onSend={send}
      onStop={() => model.stop(id)}
      onRetrySend={() => void model.retry(id)}
      retryTarget={model.activeRetryTarget ?? undefined}
      retryDisabledReason={model.activeRetryDisabledReason}
      onForkMessage={forkFromMessage}
      busy={model.activeBusy}
      canSend={model.canSend}
      disabledReason={model.activeBusy || model.usableModel ? model.sendDisabledReason : null}
      failureMessage={model.activeSendError}
    />
  );
});

const LoadingSession = observer(function LoadingSession({ title }: { title: string }) {
  const model = useShellModel();
  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title={title}
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      <LoadingState label="Loading session" />
    </Stack>
  );
});

const SessionProblem = observer(function SessionProblem({
  title,
  message,
  action,
}: {
  title: string;
  message: string;
  action?: ReactNode;
}) {
  const model = useShellModel();
  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title={title}
        sidebarOpen={model.sidebarOpen}
        onToggleSidebar={model.toggleSidebar}
      />
      <Pane padding={5}>
        <Stack gap={4}>
          <Alert title={title} message={message} />
          {action ? <Inline gap={2}>{action}</Inline> : null}
        </Stack>
      </Pane>
    </Stack>
  );
});

const ActiveSessionContent = observer(function ActiveSessionContent({
  id,
  title,
}: {
  id: string;
  title: string;
}) {
  const model = useShellModel();
  if (model.activeSessionId !== id) return <LoadingSession title={title} />;
  if (model.activeSessionStatus === 'ready') return <ActiveWorkspace key={id} id={id} />;
  if (model.activeSessionStatus === 'error') {
    return (
      <SessionProblem
        title={title}
        message={model.activeSessionError ?? SHELL_SESSION_ERROR}
        action={
          <Button variant="outline" onPress={() => void model.loadSession(id)}>
            Try again
          </Button>
        }
      />
    );
  }
  return <LoadingSession title={title} />;
});

const SessionsLoadError = observer(function SessionsLoadError() {
  const model = useShellModel();
  return (
    <SessionProblem
      title="Session workspace"
      message={model.sessionsError ?? SHELL_SESSIONS_ERROR}
      action={
        <Button variant="outline" onPress={() => void model.loadSessions()}>
          Try again
        </Button>
      }
    />
  );
});

const MissingSession = observer(function MissingSession() {
  const model = useShellModel();
  const router = useRouter();

  function startNewSession(): void {
    const id = model.newSession();
    router.replace(`/sessions/${id}`);
  }

  return (
    <SessionProblem
      title="Session not found"
      message="This session is not available in this workspace. Start a new session or return to the session workspace."
      action={
        <>
          <Button onPress={startNewSession}>Start a new session</Button>
          <Button variant="outline" onPress={() => router.navigate('/')}>
            Back to workspace
          </Button>
        </>
      }
    />
  );
});

export const SessionRoute = observer(function SessionRoute({ sessionId }: SessionRouteProps) {
  const model = useShellModel();

  useEffect(() => {
    if (sessionId === undefined) return;
    const exists = model.sessions.some((session) => session.id === sessionId);
    if (exists && model.activeSessionId !== sessionId) void model.selectSession(sessionId);
  }, [model, sessionId, model.sessions]);

  if (sessionId === undefined) {
    const activeId = model.activeSessionId;
    if (activeId === null) return <HomeWorkspace />;
    const summary = model.sessions.find((session) => session.id === activeId);
    if (summary === undefined && model.sessionsStatus === 'ready') return <MissingSession />;
    return (
      <ActiveSessionContent
        id={activeId}
        title={summary?.title ?? model.activeSessionTitle ?? 'Session workspace'}
      />
    );
  }

  const summary = model.sessions.find((session) => session.id === sessionId);
  if (summary === undefined) {
    if (model.sessionsStatus === 'error') return <SessionsLoadError />;
    if (model.sessionsStatus === 'ready') return <MissingSession />;
    return <LoadingSession title="Session workspace" />;
  }
  return <ActiveSessionContent id={sessionId} title={summary.title} />;
});
