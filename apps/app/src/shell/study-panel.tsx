import { useMemo, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { useRouter } from 'expo-router';
import type { LearningConceptView } from '@ophinion/protocol/learning';
import type { StudyStep as ProtocolStudyStep } from '@ophinion/protocol/llm';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Inline,
  LoadingState,
  PressRow,
  Stack,
  StudyEmptyNotice,
  StudyHomePanel,
  StudyPlacementPicker,
  useMessages,
  type ShellMessage,
  type StudyWorkspaceActions,
  type StudyStartAction,
  type Translate,
} from '@ophinion/ui';
import { useLearningConnection } from '../learning/connection-provider';
import { useLlmModel } from '../llm/provider';
import {
  STUDY_ADVANCE_REFRESH_REASON,
  STUDY_CONFIRM_UNRESOLVED_REASON,
  STUDY_PENDING_DISABLED_REASON,
  type SessionStudyState,
  type StudyController,
} from '../llm/study-controller';
import { useShellModel } from './context';
import { isActiveExerciseStep } from './exercise-controller';
import { ExerciseBankPanel } from './exercise-bank';
import type { ShellModel } from './model';

function cardLock(state: SessionStudyState, study: StudyController, canContinue: boolean) {
  if (state.confirmUncertain && !state.retryConfirmAvailable)
    return STUDY_CONFIRM_UNRESOLVED_REASON;
  if (state.pending !== null) return STUDY_PENDING_DISABLED_REASON;
  if (study.refreshing || study.refreshError) return STUDY_ADVANCE_REFRESH_REASON;
  if (!state.activeStep && !canContinue) return 'Nothing is due right now.';
  return null;
}

function exerciseCardActions(
  model: ShellModel,
  id: string,
  hasExercise: boolean,
  activeStep: ProtocolStudyStep | null,
): StudyWorkspaceActions | null {
  if (!hasExercise) return null;
  let activeId: string | null = null;
  if (activeStep !== null) {
    activeId = activeStep.id;
    if (isActiveExerciseStep(activeStep)) {
      return {
        interactiveStepId: activeId,
        focusStepId: activeId,
        busyStepId: model.exerciseBusyFor(id) ? activeId : null,
        disabledReason: model.exerciseDisabledReasonFor(id),
        error: model.exerciseErrorFor(id, activeStep),
        notice: model.exerciseNoticeFor(id, activeStep),
        exercise: model.exerciseControlsFor(id),
      };
    }
  }
  return {
    interactiveStepId: null,
    focusStepId: activeId,
    busyStepId: null,
    disabledReason: null,
    error: null,
    notice: null,
  };
}

export function useCardActions(
  id: string,
  messages: readonly ShellMessage[],
): StudyWorkspaceActions {
  const model = useShellModel();
  const router = useRouter();
  const learning = useLearningConnection();
  const { study } = model;
  const state = study.stateFor(id);
  const latest = messages.findLast((message) => message.role === 'study')?.step;
  const step = state.activeStep ?? latest;
  if (step !== undefined) {
    const exercise = exerciseCardActions(model, id, step.exercise !== undefined, state.activeStep);
    if (exercise !== null) return exercise;
  }
  const interactive = step && !step.readOnly ? step.id : null;
  const document = step?.tutorRequest?.document;
  const revealAvailable =
    document === undefined || document.blocks.some((block) => block.kind === 'reveal');
  let disabledReason = cardLock(state, study, learning.plan.length > 0);
  if (model.activeBusy) disabledReason = 'Wait for the reply or stop it before continuing.';
  if (learning.status !== 'ready') disabledReason = 'Reconnect to continue.';
  return {
    interactiveStepId: interactive,
    focusStepId: state.activeStep?.id ?? null,
    busyStepId: state.pending ? interactive : null,
    disabledReason,
    error: state.error && state.errorStepId ? { ...state.error, stepId: state.errorStepId } : null,
    notice:
      state.notice && state.noticeStepId ? { ...state.notice, stepId: state.noticeStepId } : null,
    onBegin: (stepId) => void study.begin(id, stepId),
    ...(revealAvailable ? { onReveal: (stepId: string) => void study.reveal(id, stepId) } : {}),
    onSkip: (stepId) => void study.skip(id, stepId),
    onConfirm: (stepId, outcome) => void study.confirm(id, stepId, outcome),
    onContinue: () => void model.continueStudyAfter(id),
    ...(!state.confirmUncertain && {
      onFinish: () => {
        model.finishStudy(id);
        router.replace('/');
      },
    }),
  };
}

function planDetails(graph: readonly LearningConceptView[]) {
  const blocked = new Set<string>();
  let earliest: string | null = null;
  for (const concept of graph) {
    if (concept.dueAt && (!earliest || concept.dueAt < earliest)) earliest = concept.dueAt;
    for (const id of concept.unmetPrerequisites) blocked.add(id);
  }
  return {
    ...(earliest ? { nextReviewAt: new Date(earliest).toLocaleString() } : {}),
    unmetPrerequisites: graph.filter(({ id }) => blocked.has(id)).map(({ title }) => title),
  };
}

function firstConceptForm(study: StudyController) {
  return {
    title: study.firstConceptTitle,
    reference: study.firstConceptReference,
    onTitleChange: study.updateFirstConceptTitle,
    onReferenceChange: study.updateFirstConceptReference,
    onSubmit: () => void study.saveFirstConcept(),
    busy: study.firstConceptSaving,
    disabled: study.firstConceptUncertain,
    titleError: study.firstConceptTitleError,
    referenceError: study.firstConceptReferenceError,
    error: study.firstConceptUncertain ? null : study.firstConceptError,
    saved: study.firstConceptSaved,
    confirmed: study.firstConceptConfirmed,
    refreshing: study.refreshing,
    refreshError: study.refreshError,
    onRetryRefresh: () => void study.refreshLearning(),
  };
}

const StudyUnavailable = observer(function StudyUnavailable() {
  const learning = useLearningConnection();
  const { study } = useShellModel();
  const llm = useLlmModel();
  const router = useRouter();
  const t = useMessages();
  if (learning.status === 'connecting') {
    return <LoadingState label={t('loadingStudyPlan')} />;
  }
  if (learning.status === 'reconnecting') {
    return <Alert title={t('reconnecting')} message={t('reconnectingStudyMessage')} />;
  }
  if (learning.status === 'error') {
    return (
      <Stack gap={2}>
        <Alert
          title={t('studyUnavailable')}
          message={learning.error ?? t('couldNotLoadStudyPlan')}
        />
        <Inline>
          {llm.connected ? (
            <Button busy={study.refreshing} onPress={() => void study.refreshLearning()}>
              {t('retryRefresh')}
            </Button>
          ) : null}
          <Button onPress={() => router.push('/settings/models')}>{t('checkConnection')}</Button>
        </Inline>
      </Stack>
    );
  }
  if (learning.isDesktop)
    return (
      <Alert title={t('daemonUnavailable')} message={learning.error ?? t('waitingLocalDaemon')} />
    );
  return (
    <Button variant="outline" onPress={() => router.push('/settings/models')}>
      {t('connectToDaemon')}
    </Button>
  );
});

function panelError(study: StudyController) {
  if (study.firstConceptUncertain) {
    return {
      title: 'Concept save status uncertain',
      message: study.firstConceptError ?? 'Refresh before saving again.',
    };
  }
  return study.globalError;
}

function resumeDetails(study: StudyController) {
  const step = study.globalActiveStep;
  if (!step) return null;
  return {
    sessionId: step.sessionId,
    sessionTitle: study.globalActiveSession?.title ?? step.title,
    conceptTitle: step.title,
    topic: step.topic,
    reason: step.reason,
    phase: step.phase,
    mode: step.mode,
  };
}

function refreshFailure(study: StudyController, refresh: () => void, t: Translate) {
  if (!study.refreshError || study.firstConceptSaved || study.firstConceptUncertain) return null;
  return (
    <Stack gap={2}>
      <Alert title={t('planUnavailable')} message={study.refreshError} />
      <Inline>
        <Button onPress={refresh} busy={study.refreshing}>
          {t('retryRefresh')}
        </Button>
      </Inline>
    </Stack>
  );
}

export const StudySessionActions = observer(function StudySessionActions({ id }: { id: string }) {
  const t = useMessages();
  const model = useShellModel();
  const learning = useLearningConnection();
  const { study } = model;
  const state = study.stateFor(id);
  const [open, setOpen] = useState(false);
  if (state.activeStep) return null;
  const busy = model.activeBusy || Boolean(state.pending);
  const locked = busy || study.refreshing || Boolean(study.refreshError) || state.confirmUncertain;
  const run = (action: () => void) => {
    setOpen(false);
    action();
  };
  return (
    <>
      {learning.status === 'ready' ? (
        <>
          <Button
            variant="outline"
            size="sm"
            onPress={() => setOpen(true)}
            disabled={busy}
            testID="study-session-actions"
            hint={t('studyHint')}
          >
            {t('study')}
          </Button>
          <AdaptiveModalSheet
            open={open}
            title={t('study')}
            subtitle={t('studyHint')}
            onClose={() => setOpen(false)}
          >
            <Stack gap={1}>
              <PressRow
                label={t('next')}
                description={t('nextHint')}
                disabled={locked}
                onPress={() => run(() => void model.startStudy('next', { sessionId: id }))}
              />
              <PressRow
                label={t('review')}
                description={t('reviewHint')}
                disabled={locked}
                onPress={() => run(() => void model.startStudy('review', { sessionId: id }))}
              />
              <PressRow
                label={t('level')}
                description={t('levelHint')}
                disabled={locked}
                onPress={() => run(() => model.openPlacement(id))}
              />
            </Stack>
          </AdaptiveModalSheet>
        </>
      ) : null}
      <ExerciseBankPanel sessionId={id} />
    </>
  );
});

export const StudySessionNotice = observer(function StudySessionNotice({ id }: { id: string }) {
  const model = useShellModel();
  const { study } = model;
  const learning = useLearningConnection();
  const state = study.stateFor(id);
  const selecting = study.placementOpen && study.placementSessionId === id;
  if (learning.status !== 'ready') return <StudyUnavailable />;
  const refresh = () => {
    void study.refreshLearning();
    void study.syncSession(id);
  };
  if (selecting && learning.graph.length > 0) {
    return (
      <StudyPlacementPicker
        concepts={learning.graph}
        focusHeading
        busy={model.activeBusy || Boolean(state.pending)}
        busyConceptId={study.placementBusyConceptId}
        error={study.placementError}
        onSelect={(conceptId) => void model.choosePlacementConcept(conceptId)}
        onCancel={study.closePlacement}
        onRefresh={() => void study.refreshLearning()}
        refreshing={study.refreshing}
        refreshError={study.refreshError}
      />
    );
  }
  const t = useMessages();
  const retry = refreshFailure(study, refresh, t);
  const error = state.error && !state.errorStepId ? state.error : null;
  const empty = state.activeStep ? null : state.empty;
  if (!retry && !error && !empty) return null;
  const details = empty && !learning.plan.length ? planDetails(learning.graph) : undefined;
  return (
    <Stack gap={2}>
      {retry}
      {error ? <Alert title={error.title} message={error.message} /> : null}
      {empty ? (
        <StudyEmptyNotice
          reason={empty}
          {...details}
          onRefresh={refresh}
          refreshing={study.refreshing}
        />
      ) : null}
    </Stack>
  );
});

export const StudyPanel = observer(function StudyPanel() {
  const router = useRouter();
  const model = useShellModel();
  const t = useMessages();
  const { study } = model;
  const learning = useLearningConnection();
  const { graph, plan } = learning;
  const details = useMemo(() => (plan.length ? {} : planDetails(graph)), [graph, plan]);
  const resume = resumeDetails(study);
  const selecting = study.placementOpen && study.placementSessionId === null;
  const busy = model.studyHomeBusy || model.activeBusy;
  const first = study.firstConceptSaving || study.firstConceptSaved || study.firstConceptUncertain;
  const refresh = () => {
    void study.refreshLearning();
    void study.ensureGlobal(true);
  };
  const navigate = ({ sessionId }: { sessionId: string | null }) => {
    if (sessionId && model.activeSessionId === sessionId) router.replace(`/sessions/${sessionId}`);
  };
  const start = (action: StudyStartAction) => {
    void model.startStudyFromHome(action).then(navigate);
  };
  if (learning.status !== 'ready') return <StudyUnavailable />;
  if (selecting && graph.length) {
    return (
      <StudyPlacementPicker
        concepts={graph}
        focusHeading
        busy={busy}
        busyConceptId={study.placementBusyConceptId}
        error={study.placementError}
        onSelect={(conceptId) => void model.choosePlacementConcept(conceptId).then(navigate)}
        onCancel={study.closePlacement}
        onRefresh={refresh}
        refreshing={study.refreshing}
        refreshError={study.refreshError}
      />
    );
  }
  const actions = {
    onStart: () => start('learn'),
    onContinue: () => start('learn'),
    onNext: () => start('next'),
    onReview: () => start('review'),
    onCheckLevel: () => model.openPlacement(null),
    busy: busy || study.refreshing || !!study.refreshError,
  };
  return (
    <Stack gap={3}>
      {refreshFailure(study, refresh, t)}
      <StudyHomePanel
        {...details}
        graphEmpty={first || (!graph.length && !resume)}
        firstConcept={firstConceptForm(study)}
        loading={study.globalLoading && !study.globalLoaded}
        error={panelError(study)}
        {...actions}
        recommendation={plan[0] ?? null}
        resume={resume}
        empty={study.globalEmpty ?? (!plan.length && !resume ? 'nothing_due' : null)}
        refreshing={study.refreshing}
        onRefresh={refresh}
      />
      {resume === null ? <ExerciseBankPanel /> : null}
    </Stack>
  );
});
