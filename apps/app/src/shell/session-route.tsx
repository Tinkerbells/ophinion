// New file (not derived from Paseo): shared route for the session workspace and session links.

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import { useLocalSearchParams, usePathname, useRouter } from 'expo-router';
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
  type ComposerTutorProps,
  type TutorWorkspaceActions,
} from '@ophinion/ui';
import { metrics } from '@ophinion/ui/tokens';
import { SHELL_SESSION_ERROR, SHELL_SESSIONS_ERROR } from './model';
import { useLlmModel } from '../llm/provider';
import { useShellModel } from './context';
import { useLearningConnection } from '../learning/connection-provider';
import { StudyPanel, StudySessionActions, StudySessionNotice, useCardActions } from './study-panel';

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
        sessionId === null ? model.selectHomeModel(next) : void model.selectModel(sessionId, next)
      }
      onConfigure={() => router.push('/settings/models')}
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
  const modelId = model.activeModelSelection.modelId;
  useEffect(() => {
    if (modelId !== undefined) void model.ensureTutorAccess(modelId);
  }, [model, modelId]);
  const composerTutor: ComposerTutorProps = {
    access: model.tutorAccessFor(modelId),
    loading: model.tutorAccessLoadingFor(modelId),
    error: model.tutorAccessErrorFor(modelId),
    onConfigure: () => router.push('/settings/models'),
    ...(modelId !== undefined ? { onRetry: () => void model.refreshTutorAccess(modelId) } : {}),
  };

  async function submit(): Promise<void> {
    if (model.activeSessionId !== null) return;
    const pending = model.send();
    const opened = model.activeSessionId;
    if (opened !== null) router.replace(`/sessions/${opened}`);
    await pending;
    if (opened === null && model.activeSessionId !== null) {
      router.replace(`/sessions/${model.activeSessionId}`);
    }
  }

  return (
    <SessionWorkspace
      title="Session workspace"
      messages={[]}
      emptyActions={<StudyPanel />}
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
      composerTutor={composerTutor}
      onSend={submit}
      onStop={() => model.stop()}
      busy={false}
      canSend={model.canSend}
      disabledReason={model.usableModel ? model.sendDisabledReason : null}
      failureMessage={model.homeCommandError}
    />
  );
});

const ActiveWorkspace = observer(function ActiveWorkspace({ id }: { id: string }) {
  const model = useShellModel();
  const router = useRouter();
  const openers = useShellOpeners();
  const colors = useTheme();
  const messages = model.activeSessionMessages;
  const intent = model.composerIntentFor(id);
  const study = useCardActions(id, messages);
  const modelId = model.modelSelectionFor(id).modelId;
  const activeStep = model.study.activeStepFor(id);
  const streamingMessage = model.activeStreamingMessage;
  const learning = model.learningInteractionFor(id) ?? undefined;
  useEffect(() => {
    if (modelId !== undefined) void model.ensureTutorAccess(modelId);
  }, [model, modelId]);
  const tutor: TutorWorkspaceActions = {
    busyMessageId: model.tutorBusyMessageIdFor(id),
    disabledReason: model.tutorWorkspaceDisabledReason(id),
    error: model.tutorErrorFor(id),
    notice: model.tutorProgramNoticeFor(id),
    activeStep: activeStep ? { id: activeStep.id, revision: activeStep.revision } : null,
    onGenerateProgram: (messageId) => {
      void model.tutorPrograms.generateProgram(id, messageId);
    },
    onRetryProgram: (input) => {
      void model.tutorPrograms.retryProgram(id, input);
    },
    onCancelProgram: (input) => {
      void model.tutorPrograms.cancelProgram(id, input);
    },
    onRejectProgram: (input) => {
      void model.tutorPrograms.rejectProgram(id, input);
    },
    onReviseProgram: (input) => {
      void model.tutorPrograms.reviseProgram(id, input);
    },
    onApplyProgram: (input) => {
      void model.tutorPrograms.applyProgram(id, input);
    },
    onStartLearning: () => {
      void model.startStudy('learn', { sessionId: id });
    },
    onCheckLevel: () => model.openPlacement(id),
    onOpenGraph: () => router.push('/graph'),
    onConfirmAssessment: (input) => {
      void model.confirmTutorAssessment(id, input);
    },
    onDismissEffect: (messageId) => {
      model.dismissTutorEffect(id, messageId);
    },
  };
  const composerTutor: ComposerTutorProps = {
    access: model.tutorAccessFor(modelId),
    loading: model.tutorAccessLoadingFor(modelId),
    busy: model.activeBusy,
    error: model.tutorAccessErrorFor(modelId),
    onConfigure: () => router.push('/settings/models'),
    ...(modelId !== undefined ? { onRetry: () => void model.refreshTutorAccess(modelId) } : {}),
  };
  const reviewModelId = model.reviewModelIdFor(id);
  const onSubmitManually = () => {
    if (model.activeSessionId === id) void model.sendStudyAnswer(true);
  };
  // Read expansion entries during the observer render so toggling a disclosure re-renders.
  for (const message of messages) {
    if (message.reasoning !== undefined) model.isReasoningExpanded(message.id);
  }
  if (streamingMessage?.reasoning !== undefined) {
    model.isReasoningExpanded(streamingMessage.id);
  }
  const send = () => {
    if (model.activeSessionId !== id) return;
    if (intent === 'answer') {
      const wantsFeedback =
        reviewModelId !== undefined && model.reviewModelIdFor(id) === reviewModelId;
      void model.sendStudyAnswer(!wantsFeedback);
    } else {
      void model.send();
    }
  };
  const forkFromMessage = useCallback(
    (messageId: string) => {
      void model.forkSession(id, messageId).then((forkId) => {
        if (forkId && model.activeSessionId === forkId) router.navigate(`/sessions/${forkId}`);
      });
    },
    [id, model, router],
  );
  const actionError = model.activeActionError;
  return (
    <Stack gap={0} fill>
      {actionError ? <Alert title="Session change failed" message={actionError} /> : null}
      {model.activeBusy && !model.activeSending ? (
        <LoadingState label="Waiting for the current response to finish" />
      ) : null}
      <SessionWorkspace
        title={model.activeSessionTitle ?? 'New session'}
        messages={messages}
        hasOlderMessages={model.activeHasOlderMessages}
        loadingOlderMessages={model.activeLoadingOlderMessages}
        olderMessagesError={model.activeOlderMessagesError}
        onLoadOlderMessages={() => void model.loadOlderMessages(id)}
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
        study={study}
        studyActions={<StudySessionActions id={id} />}
        studyNotice={<StudySessionNotice id={id} />}
        tutor={tutor}
        learning={learning}
        composerTutor={composerTutor}
        intent={intent}
        onIntentChange={(value) => model.setComposerIntent(id, value)}
        answerIntent={model.answerIntentFor(id)}
        sending={model.sendingAnswerFor(id)}
        reviewModelId={reviewModelId}
        onSubmitManually={onSubmitManually}
        draft={model.composerDraftFor(id)}
        onDraftChange={model.updateComposerDraft}
        attachments={model.attachmentsFor(id)}
        onAttachmentsChange={(items) => model.setAttachments(id, items)}
        onSend={send}
        onStop={() => model.stop(id)}
        onRetrySend={() => void model.retry(id)}
        retryTarget={model.activeRetryTarget ?? undefined}
        retryDisabledReason={model.activeRetryDisabledReason}
        onForkMessage={forkFromMessage}
        busy={model.activeSending}
        canSend={model.canSend}
        disabledReason={model.activeBusy || model.usableModel ? model.sendDisabledReason : null}
        failureMessage={model.activeSendError}
      />
    </Stack>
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
  const router = useRouter();
  const { study } = useLocalSearchParams<{ study?: string }>();
  const handled = useRef<string | undefined>(undefined);
  // On wide screens the origin stays mounted under Settings. Never navigate out of the dialog.
  const pathname = usePathname();
  const ready = useLearningConnection().status === 'ready' && pathname === '/';
  useEffect(() => {
    if (!study) {
      handled.current = undefined;
      return;
    }
    if (sessionId || !ready || handled.current === study) return;
    handled.current = study;
    void model.handleLegacyStudyEntry(study).then((result) => {
      if (handled.current !== study) return;
      router.replace(result.sessionId ? `/sessions/${result.sessionId}` : '/');
    });
  }, [model, router, ready, sessionId, study]);

  const id = sessionId ?? model.activeSessionId;
  useEffect(() => {
    model.setWorkspaceMounted(true, id);
    return () => model.setWorkspaceMounted(false, id);
  }, [model, id]);
  const status = id === null ? null : model.sessionRouteStatus(id);
  useEffect(() => {
    if (id === null || (status !== 'available' && status !== 'lookup')) return;
    if (model.activeSessionId !== id || model.activeSessionStatus === 'idle')
      void model.selectSession(id);
  }, [model, id, status, model.historyIdentity]);

  if (id === null) return <HomeWorkspace />;
  if (status === 'missing') return <MissingSession />;
  if (status === 'error') return <SessionsLoadError />;
  if (status === 'loading') return <LoadingSession title="Session workspace" />;
  const title =
    model.activeSessionId === id
      ? model.activeSessionTitle
      : model.sessions.find((session) => session.id === id)?.title;
  return <ActiveSessionContent id={id} title={title ?? 'Session workspace'} />;
});
