// New file (not derived from Paseo): app-local MobX shell model with per-session state.

import {
  LEARNING_ANSWER_MAX_LENGTH,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  TUTOR_RESPONSE_TEXT,
  type ChatSessionSummary,
  type ChatSessionsSnapshot,
  type ExerciseAction,
  type ExerciseResult,
  type StudyEmptyReason,
  type StudyOutcome,
  type StudyResult,
  type StudyStartAction,
  type StudyStep,
  type TutorAccess,
} from '@ophinion/protocol/llm';
import {
  EMPTY_SHELL_REGISTRY,
  closeContext as closeRegistryContext,
  registerDestination as registerRegistryDestination,
  removeDestination as removeRegistryDestination,
  parseSlashCommand,
  releaseAttachmentUri,
  requestContext as requestRegistryContext,
  safeModelReason,
  selectDestination as selectRegistryDestination,
  studySlashAction,
  type ComposerAnswerIntent,
  type ComposerAttachment,
  type ComposerIntent,
  type ExerciseControls,
  type LearningInteraction,
  type ModelOption,
  type ModelSelection,
  type ShellDestination,
  type ShellMessage,
  type ShellRegistryState,
  type ShellSessionSummary,
} from '@ophinion/ui';
import {
  actionBound,
  computed,
  makeObservable,
  observable,
  observableRef,
  runInAction,
} from 'mobx';
import {
  PROGRAM_GOAL_REQUIRED_REASON,
  parseProgramCommandArgs,
} from '../llm/program-generation-commands';
import {
  isLearningSelectionBlock,
  learningBlockWidgetId,
  learningDocumentOfStep,
  learningResponseBlockOfStep,
  learningSelectionAnswer,
  learningTextLimitOfBlock,
  STUDY_ANSWER_UNCERTAIN_NOTICE,
  STUDY_CONFIRM_UNRESOLVED_REASON,
  STUDY_NOT_CONNECTED_NOTICE,
  STUDY_PENDING_DISABLED_REASON,
  STUDY_SELECTION_REQUIRED_REASON,
  STUDY_SESSION_DELETE_BLOCKED_ERROR,
  StudyController,
  type LearningResponseBlock,
  type StudyLearningBackend,
  type StudyNotice,
} from '../llm/study-controller';
import { learningWidgets } from './learning-widgets';
import {
  EXERCISE_BUSY_REASON,
  EXERCISE_SELECTION_REQUIRED_MESSAGE,
  EXERCISE_UNAVAILABLE_ERROR,
  ExerciseController,
  exerciseClarification,
  exerciseStageAcceptsAnswer,
  isActiveExerciseStep,
  type ExerciseNotice,
} from './exercise-controller';
import {
  TUTOR_PROGRAM_CONNECT_REASON,
  TUTOR_PROGRAM_DISCONNECTED_ERROR,
  TUTOR_PROGRAM_EMPTY_INSTRUCTION_ERROR,
  TutorProgramController,
  type TutorNotice,
} from '../llm/tutor-program-controller';
import { DESKTOP_UNAVAILABLE_STATUS, type DesktopShellStatus } from './desktop-bootstrap';
import {
  appendReply,
  chatId,
  HistoryWatch,
  missingSession,
  savedSelection,
} from './session-history';
import {
  UnavailableWorkspaceSource,
  WorkspaceSendError,
  workspaceSendReason,
  type WorkspaceReply,
  type WorkspaceSendTurn,
  type WorkspaceSession,
  type WorkspaceSource,
  type WorkspaceTutorTurn,
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from './workspace-source';

export type SessionsStatus = 'idle' | 'loading' | 'ready' | 'error';
export type SessionLoadStatus = 'idle' | 'loading' | 'ready' | 'error';
export type RetryTarget = 'draft' | 'previous';

export const SHELL_SESSIONS_ERROR =
  'Session history could not be loaded. Check the connection and try again.';
export const SHELL_SESSION_ERROR = 'This session could not be loaded. Try again.';
const FORK_ERROR = 'The session could not be forked. Try again.';
const DELETE_ERROR = 'The session could not be deleted. Try again.';
const SELECTION_ERROR = 'The model selection could not be saved. Choose the model again.';
export const SHELL_SEND_ERROR =
  'The message could not be sent. Check the connection and try again.';
export const SHELL_BUSY_REASON =
  'Wait for the current response to finish or stop it before sending.';
export const SHELL_EMPTY_DRAFT_REASON = 'Type a message before sending.';
export const SHELL_NO_MODEL_REASON =
  'No model is configured yet. Configure a provider and model before sending.';
export const SHELL_NO_USABLE_MODEL_REASON =
  'No available model is configured. Choose another model or update its configuration.';
export const SHELL_MODEL_UNAVAILABLE_REASON =
  'The selected model is unavailable. Choose another model or update its configuration.';
export const SHELL_MODEL_NOT_CONFIGURED_REASON =
  'The selected model is no longer configured. Choose another model.';
export const SHELL_STUDY_PENDING_REASON = STUDY_PENDING_DISABLED_REASON;
export const LEARNING_HINT_REQUEST_DRAFT = 'Give me a hint for this question.';

export const TUTOR_ACCESS_LOAD_FAILED_ERROR =
  'Tutor access could not be checked. Check the connection and try again.';
export const TUTOR_ACCESS_UPDATE_FAILED_ERROR =
  'Tutor access could not be updated. Check the connection and try again.';
export const TUTOR_ACCESS_LOADING_REASON = 'Checking tutor access.';
export const TUTOR_ACCESS_OFF_REASON = 'Tutor is off for this model.';
export const TUTOR_ACCESS_UNAVAILABLE_FALLBACK =
  'Tutor is not available for this model. Plain chat and manual study still work.';
export const TUTOR_ACCESS_EMPTY_INSTRUCTION_ERROR = TUTOR_PROGRAM_EMPTY_INSTRUCTION_ERROR;
export const TUTOR_ASSESSMENT_OUTDATED_NOTICE: StudyNotice = Object.freeze({
  title: 'Outdated suggestion',
  message: 'The step or answer changed. Use the current study controls.',
});
export const EXERCISE_TUTOR_DISABLED_REASON = 'Tutor actions are unavailable during an exercise.';

export interface TutorAccessView extends TutorAccess {
  readonly loading?: boolean;
  readonly busy?: boolean;
  readonly error?: string | null;
}

export interface TutorAssessmentConfirm {
  readonly messageId: string;
  readonly stepId: string;
  readonly revision: number;
  readonly outcome: StudyOutcome;
}

export interface StudyHomeOutcome {
  readonly ok: boolean;
  readonly sessionId: string | null;
  readonly step: StudyStep | null;
  readonly empty: StudyEmptyReason | null;
  readonly error: StudyNotice | null;
}

interface SubmissionPayload {
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  /** Captured when a turn fails so retry resubmits the same model selection. */
  readonly selection?: ModelSelection;
  readonly turn?: WorkspaceSendTurn;
}

interface AnswerIntentBase {
  readonly stepId: string;
  readonly title: string;
  readonly mode: StudyStep['mode'];
  readonly required: boolean;
}

interface AnswerIntentGate {
  readonly canSubmit: boolean;
  readonly submitReason: string | null;
}

interface AnswerIntentCheck {
  readonly structured?: true;
  readonly label: string;
  readonly invalidReason?: string | null;
}

interface AnswerSubmission {
  readonly stepId: string;
  readonly answer: string;
  readonly selection?: readonly string[];
  readonly manualFallback?: boolean;
}

interface AnswerReviewTarget {
  readonly reviewSelection: ModelSelection | null;
  readonly reviewModelId: string | undefined;
}

type SendMode = 'consume' | 'retained' | 'silent' | 'response';

interface TurnPosition {
  readonly attempt: number;
  readonly segment: number;
  readonly seq: number;
}

interface StreamingTurn {
  messageId: string | null;
  position: TurnPosition | null;
  text: string;
  reasoning: string;
  truncated: boolean;
  hasContent: boolean;
  /** Sticky once answer text arrives so reasoning labels never flap on interleaved deltas. */
  answerStarted: boolean;
  pendingUpdate: WorkspaceTurnUpdate | null;
  cancelFrame: (() => void) | null;
  stopped: boolean;
  finished: boolean;
}

interface PendingSend extends SubmissionPayload {
  readonly controller: AbortController;
  readonly revision: number;
  readonly retryingRetained: boolean;
  readonly silent: boolean;
  readonly selection: ModelSelection;
  readonly learnerMessage: ShellMessage;
  readonly stream: StreamingTurn;
  committed: boolean;
}

interface TutorAccessState {
  readonly access: TutorAccess | null;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly loadedIdentity: string | undefined;
}

interface SessionEntry {
  readonly messages: readonly ShellMessage[];
  readonly pendingMessage: ShellMessage | null;
  /** In-progress assistant reply shown after the pending learner turn. */
  readonly streamingMessage: ShellMessage | null;
  readonly status: SessionLoadStatus;
  readonly error: string | null;
  readonly sendError: string | null;
  readonly failedSubmission: SubmissionPayload | null;
  readonly restoredFailure: boolean;
  readonly contextUsedTokens: number | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly stopping: boolean;
  readonly olderError: string | null;
  readonly actionError: string | null;
  readonly busy: boolean;
}

export interface ShellModelOptions {
  /** Schedules one batched streaming commit; defaults to rAF with a timer fallback. */
  readonly scheduleFrame?: (callback: () => void) => () => void;
}

const NEW_SESSION_TITLE = 'New session';
const BRANCH_TITLE_PREFIX = 'Branch of ';
const STREAM_FRAME_FALLBACK_MS = 16;
const EMPTY_MESSAGES: readonly ShellMessage[] = [];
const EMPTY_SELECTION: ModelSelection = {};
const EMPTY_ATTACHMENTS: readonly ComposerAttachment[] = [];
const EMPTY_LEARNING_WIDGETS: readonly string[] = Object.freeze([]);
const EMPTY_ENTRY: SessionEntry = {
  messages: EMPTY_MESSAGES,
  pendingMessage: null,
  streamingMessage: null,
  status: 'idle',
  error: null,
  sendError: null,
  failedSubmission: null,
  restoredFailure: false,
  contextUsedTokens: null,
  hasOlder: false,
  loadingOlder: false,
  stopping: false,
  olderError: null,
  actionError: null,
  busy: false,
};

function defaultScheduleFrame(callback: () => void): () => void {
  if (
    typeof globalThis.requestAnimationFrame === 'function' &&
    typeof globalThis.cancelAnimationFrame === 'function'
  ) {
    const handle = globalThis.requestAnimationFrame(() => callback());
    return () => globalThis.cancelAnimationFrame(handle);
  }
  const handle = setTimeout(callback, STREAM_FRAME_FALLBACK_MS);
  return () => clearTimeout(handle);
}

function createStreamingTurn(): StreamingTurn {
  return {
    messageId: null,
    position: null,
    text: '',
    reasoning: '',
    truncated: false,
    hasContent: false,
    answerStarted: false,
    pendingUpdate: null,
    cancelFrame: null,
    stopped: false,
    finished: false,
  };
}

function compareTurnPosition(left: TurnPosition, right: TurnPosition): number {
  return left.attempt - right.attempt || left.segment - right.segment || left.seq - right.seq;
}

/** Saved rows come from the daemon. Drafts and pending turns stay keyed by their original id. */
export class ShellModel {
  sidebarOpen = false;
  search = '';
  sessions: readonly ShellSessionSummary[] = [];
  sessionsStatus: SessionsStatus = 'idle';
  sessionsError: string | null = null;
  hasOlderSessions = false;
  loadingOlderSessions = false;
  olderSessionsError: string | null = null;
  deleteError: string | null = null;
  activeSessionId: string | null = null;
  homeDraft = '';
  homeSelection: ModelSelection = EMPTY_SELECTION;
  homeAttachments: readonly ComposerAttachment[] = EMPTY_ATTACHMENTS;
  homeCommandError: string | null = null;
  studyHomeBusy = false;
  readonly study: StudyController;
  readonly exercises: ExerciseController;
  readonly tutorPrograms: TutorProgramController;
  private readonly tutorAccessStates = observable.map<string, TutorAccessState>(undefined, {
    deep: false,
  });
  private readonly tutorAccessTokens = new Map<string, number>();
  private readonly tutorAccessPromises = new Map<string, Promise<TutorAccess | null>>();
  private readonly tutorConfirmErrors = observable.map<
    string,
    { readonly messageId: string; readonly notice: StudyNotice }
  >(undefined, { deep: false });
  private readonly tutorConfirmBusy = observable.map<string, string>(undefined, { deep: false });
  private tutorConnectedState = false;
  private readonly drafts = observable.map<string, string>();
  private readonly sessionAttachments = observable.map<string, readonly ComposerAttachment[]>(
    undefined,
    { deep: false },
  );
  private readonly sessionData = observable.map<string, SessionEntry>(undefined, { deep: false });
  private readonly draftRevisions = new Map<string, number>();
  modelCatalog: readonly ModelOption[] = [];
  private readonly modelSelections = observable.map<string, ModelSelection>(undefined, {
    deep: false,
  });
  modelMenuRequest = 0;
  registry: ShellRegistryState = EMPTY_SHELL_REGISTRY;
  desktopStatus: DesktopShellStatus = DESKTOP_UNAVAILABLE_STATUS;

  private readonly source: WorkspaceSource;
  private readonly scheduleFrame: (callback: () => void) => () => void;
  private readonly reasoningExpansion = observable.map<string, boolean>();
  /** Ids currently shown as an in-progress streaming message; O(1) default expansion lookup. */
  private readonly streamingMessageIds = new Set<string>();
  private readonly localSessionIds = new Set<string>();
  private readonly saved = observable.map<string, ChatSessionSummary>(undefined, { deep: false });
  private readonly missing = observable.set<string>();
  private listWatch?: HistoryWatch<ChatSessionsSnapshot>;
  historyIdentity: string | undefined = undefined;
  private readonly transcripts = new Map<string, HistoryWatch<WorkspaceSession>>();
  private workspaceMounted = true;
  private readonly selecting = new Map<string, ModelSelection>();
  private readonly composerIntents = observable.map<
    string,
    { readonly intent: ComposerIntent; readonly stepId: string }
  >(undefined, { deep: false });
  private learningSource: StudyLearningBackend | null = null;
  private studyConnectedSeen = false;
  private readonly failedTurns = new Map<
    string,
    { turn: WorkspaceSendTurn; revision: number; selection: ModelSelection }
  >();
  private readonly localReasoning = new Map<string, Map<string, string>>();
  private readonly sendControllers = new Map<string, AbortController>();
  private readonly pendingSends = new Map<string, PendingSend>();
  // Accepted submissions move from pending ownership to the session transcript.
  private readonly acceptedAttachments = new Map<string, ReadonlyMap<string, ComposerAttachment>>();
  private localSessionCounter = 0;
  private localMessageCounter = 0;
  private homeSubmitting = false;
  private disposed = false;
  private modelCatalogFromLlm = true;

  constructor(
    source: WorkspaceSource = new UnavailableWorkspaceSource(),
    options: ShellModelOptions = {},
  ) {
    this.source = source;
    this.scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
    this.study = new StudyController({
      backend: () => {
        const source = this.source;
        if (source.studyAction === undefined || source.getActiveStudyStep === undefined) {
          return null;
        }
        return {
          identity: source.historyIdentity,
          connected: source.studyConnected ?? true,
          studyAction: (args) =>
            source.studyAction?.(args) ?? Promise.reject(new Error('Study action unavailable')),
          getActiveStudyStep: (args) =>
            source.getActiveStudyStep?.(args) ??
            Promise.reject(new Error('Study lookup unavailable')),
        };
      },
      learning: () => this.learningSource,
      onSessionSummary: (summary) => {
        if (this.disposed) return;
        runInAction(() => this.adoptStudySummary(summary));
      },
      onRequestSessionReload: (sessionId) => {
        if (this.disposed || this.activeSessionId !== sessionId || !this.workspaceMounted) return;
        void this.reloadStudySession(sessionId);
      },
    });
    this.exercises = new ExerciseController({
      activeStep: (sessionId) => this.study.activeStepFor(sessionId),
      send: (action) => this.exerciseAction(action),
      unavailableReason: () => this.exerciseUnavailableReason(),
      externalBusy: (sessionId) => this.study.stateFor(sessionId).pending !== null,
    });
    this.tutorPrograms = new TutorProgramController({
      backend: () => {
        const source = this.source;
        if (source.tutorProgramAction === undefined) return null;
        return {
          identity: source.historyIdentity,
          connected: source.tutorConnected ?? true,
          tutorProgramAction: (args) => source.tutorProgramAction!(args),
        };
      },
      onProgramApplied: () => {
        if (!this.disposed) void this.study.refreshLearning();
      },
      onAccessDenied: () => {
        if (this.disposed) return;
        const modelId = this.activeModelSelection.modelId;
        if (modelId !== undefined) void this.ensureTutorAccess(modelId, true);
      },
    });
    makeObservable(this, {
      sidebarOpen: observableRef,
      search: observableRef,
      sessions: observableRef,
      sessionsStatus: observableRef,
      historyIdentity: observableRef,
      sessionsError: observableRef,
      hasOlderSessions: observableRef,
      loadingOlderSessions: observableRef,
      olderSessionsError: observableRef,
      deleteError: observableRef,
      activeSessionId: observableRef,
      homeDraft: observableRef,
      homeSelection: observableRef,
      homeAttachments: observableRef,
      homeCommandError: observableRef,
      studyHomeBusy: observableRef,
      modelCatalog: observableRef,
      modelMenuRequest: observableRef,
      registry: observableRef,
      desktopStatus: observableRef,
      sidebarSessions: computed,
      activeDraft: computed,
      activeAttachments: computed,
      activeSessionTitle: computed,
      activeSessionMessages: computed,
      activePendingMessage: computed,
      activeStreamingMessage: computed,
      activeSessionStatus: computed,
      activeSessionError: computed,
      activeSendError: computed,
      activeRetryTarget: computed,
      activeRetryDisabledReason: computed,
      activeContextUsedTokens: computed,
      activeBusy: computed,
      activeSending: computed,
      activeHasOlderMessages: computed,
      activeLoadingOlderMessages: computed,
      activeOlderMessagesError: computed,
      activeActionError: computed,
      defaultModelSelection: computed,
      activeModelSelection: computed,
      usableModel: computed,
      modelUnavailableReason: computed,
      sendDisabledReason: computed,
      canSend: computed,
      destinations: computed,
      selectedDestinationId: computed,
      selectedDestination: computed,
      contextRequested: computed,
      toggleSidebar: actionBound,
      setSidebarOpen: actionBound,
      setSearch: actionBound,
      setDesktopStatus: actionBound,
      loadSessions: actionBound,
      loadOlderSessions: actionBound,
      loadOlderMessages: actionBound,
      deleteSession: actionBound,
      selectSession: actionBound,
      setWorkspaceMounted: actionBound,
      loadSession: actionBound,
      newSession: actionBound,
      forkSession: actionBound,
      setDraft: actionBound,
      setHomeDraft: actionBound,
      setAttachments: actionBound,
      setHomeAttachments: actionBound,
      updateDraft: actionBound,
      updateComposerDraft: actionBound,
      setComposerIntent: actionBound,
      send: actionBound,
      sendStudyAnswer: actionBound,
      selectLearningAnswer: actionBound,
      requestLearningHint: actionBound,
      startStudy: actionBound,
      startStudyFromHome: actionBound,
      choosePlacementConcept: actionBound,
      openPlacement: actionBound,
      continueStudyAfter: actionBound,
      finishStudy: actionBound,
      handleLegacyStudyEntry: actionBound,
      setStudyLearning: actionBound,
      syncStudyConnection: actionBound,
      ensureTutorAccess: actionBound,
      refreshTutorAccess: actionBound,
      invalidateTutorAccess: actionBound,
      setTutorAccess: actionBound,
      confirmTutorAssessment: actionBound,
      clearTutorConfirmError: actionBound,
      dismissTutorEffect: actionBound,
      leaveActiveSession: actionBound,
      retry: actionBound,
      stop: actionBound,
      updateModelCatalog: actionBound,
      selectModel: actionBound,
      selectHomeModel: actionBound,
      registerDestination: actionBound,
      selectDestination: actionBound,
      removeDestination: actionBound,
      requestContext: actionBound,
      closeContext: actionBound,
      requestModelSelection: actionBound,
      setReasoningExpanded: actionBound,
      toggleReasoningExpanded: actionBound,
      dispose: actionBound,
      useExternalModelCatalog: actionBound,
    });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Revives the model after a StrictMode effect cleanup; idle when already running. */
  start(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.study.revive();
    this.exercises.revive();
    this.tutorPrograms.revive();
    void this.loadSessions();
    const id = this.activeSessionId;
    if (id && this.workspaceMounted && this.isSavedSession(id)) void this.loadSession(id);
  }

  /** False when an injected fixture/story source owns the catalog instead of the LLM model. */
  get usesLlmModelCatalog(): boolean {
    return this.modelCatalogFromLlm;
  }

  get sidebarSessions(): readonly ShellSessionSummary[] {
    return this.sessions.map((session) =>
      this.sessionData.get(session.id)?.busy ? { ...session, busy: true } : session,
    );
  }

  get activeDraft(): string {
    return this.activeSessionId === null ? this.homeDraft : this.draftFor(this.activeSessionId);
  }

  get activeAttachments(): readonly ComposerAttachment[] {
    const id = this.activeSessionId;
    return id === null ? this.homeAttachments : this.attachmentsFor(id);
  }

  get activeSessionTitle(): string | null {
    const id = this.activeSessionId;
    return id === null
      ? null
      : (this.saved.get(id)?.title ?? this.sessions.find((item) => item.id === id)?.title ?? null);
  }

  get activeSessionMessages(): readonly ShellMessage[] {
    const id = this.activeSessionId;
    return id === null ? EMPTY_MESSAGES : this.messagesFor(id);
  }

  get activePendingMessage(): ShellMessage | null {
    const id = this.activeSessionId;
    return id === null ? null : (this.sessionData.get(id)?.pendingMessage ?? null);
  }

  get activeStreamingMessage(): ShellMessage | null {
    const id = this.activeSessionId;
    return id === null ? null : (this.sessionData.get(id)?.streamingMessage ?? null);
  }

  get activeSessionStatus(): SessionLoadStatus {
    const id = this.activeSessionId;
    return id === null ? 'idle' : (this.sessionData.get(id)?.status ?? 'idle');
  }

  get activeSessionError(): string | null {
    const id = this.activeSessionId;
    return id === null ? null : (this.sessionData.get(id)?.error ?? null);
  }

  get activeSendError(): string | null {
    const id = this.activeSessionId;
    return id === null ? null : (this.sessionData.get(id)?.sendError ?? null);
  }

  get activeRetryTarget(): RetryTarget | null {
    const id = this.activeSessionId;
    return id === null ? null : this.retryTargetFor(id);
  }

  get activeRetryDisabledReason(): string | null {
    const id = this.activeSessionId;
    return id === null ? null : this.retryDisabledReasonFor(id);
  }

  get activeContextUsedTokens(): number | undefined {
    const id = this.activeSessionId;
    return id === null ? undefined : this.contextUsedTokensFor(id);
  }

  private get activeEntry(): SessionEntry {
    return this.activeSessionId === null ? EMPTY_ENTRY : this.entryFor(this.activeSessionId);
  }

  get activeSending(): boolean {
    return this.activeEntry.busy && !this.activeEntry.stopping;
  }

  get activeHasOlderMessages(): boolean {
    return this.activeEntry.hasOlder;
  }

  get activeLoadingOlderMessages(): boolean {
    return this.activeEntry.loadingOlder;
  }

  get activeOlderMessagesError(): string | null {
    return this.activeEntry.olderError;
  }

  get activeActionError(): string | null {
    return this.activeEntry.actionError;
  }

  get activeBusy(): boolean {
    const id = this.activeSessionId;
    return id === null ? false : this.isBusy(id);
  }

  get defaultModelSelection(): ModelSelection {
    const ready = this.modelCatalog.find((option) => option.status === 'ready');
    return ready ? { modelId: ready.id } : EMPTY_SELECTION;
  }

  get activeModelSelection(): ModelSelection {
    const id = this.activeSessionId;
    if (id === null) {
      return this.homeSelection.modelId === undefined
        ? this.defaultModelSelection
        : this.homeSelection;
    }
    return this.modelSelectionFor(id);
  }

  get usableModel(): ModelOption | null {
    return this.usableModelForSelection(this.activeModelSelection);
  }

  get modelUnavailableReason(): string | null {
    return this.modelReasonForSelection(this.activeModelSelection);
  }

  private exerciseSendDisabledReason(id: string): string | null | undefined {
    const step = this.study.activeStepFor(id);
    if (step === null || !isActiveExerciseStep(step)) return undefined;
    if (this.exercises.isBusy(id)) return EXERCISE_BUSY_REASON;
    if (this.composerIntentFor(id) === 'ask') {
      return this.draftFor(id).trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
    }
    const intent = this.answerIntentFor(id);
    if (intent === null) return 'This exercise stage does not accept an answer.';
    if (intent.structured === true) {
      return intent.canSubmit ? null : (intent.submitReason ?? EXERCISE_SELECTION_REQUIRED_MESSAGE);
    }
    if (!intent.canSubmit) {
      return (
        intent.submitReason ??
        (this.composerDraftFor(id).trim().length === 0
          ? SHELL_EMPTY_DRAFT_REASON
          : 'Complete your answer before submitting.')
      );
    }
    return this.composerDraftFor(id).trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
  }

  get sendDisabledReason(): string | null {
    const id = this.activeSessionId;
    if (id !== null && this.isBusy(id)) return SHELL_BUSY_REASON;
    if (id !== null) {
      const exerciseReason = this.exerciseSendDisabledReason(id);
      if (exerciseReason !== undefined) return exerciseReason;
    }
    const draft = id === null ? this.homeDraft : this.draftFor(id);
    const studyCommand = this.studySlashActionFor(draft) !== null;
    const modelReason = studyCommand
      ? null
      : this.modelReasonForSelection(this.activeModelSelection);
    if (modelReason !== null) return modelReason;
    return draft.trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
  }

  get canSend(): boolean {
    return this.sendDisabledReason === null;
  }

  get destinations(): readonly ShellDestination[] {
    return this.registry.destinations;
  }

  get selectedDestinationId(): string | null {
    return this.registry.selectedId;
  }

  get selectedDestination(): ShellDestination | null {
    return this.registry.destinations.find((item) => item.id === this.registry.selectedId) ?? null;
  }

  get contextRequested(): boolean {
    return this.registry.contextRequested;
  }

  toggleSidebar(): void {
    this.sidebarOpen = !this.sidebarOpen;
  }

  setSidebarOpen(open: boolean): void {
    this.sidebarOpen = open;
  }

  setSearch(query: string): void {
    this.search = query;
  }

  setDesktopStatus(status: DesktopShellStatus): void {
    this.desktopStatus = status;
  }

  private get persistent(): boolean {
    return !!(this.source.listSessionPage || this.source.subscribeSessions);
  }

  isSavedSession(id: string): boolean {
    return this.saved.has(id);
  }

  /** A tail page cannot prove an arbitrary deep link is missing. */
  sessionRouteStatus(id: string): 'available' | 'lookup' | 'missing' | 'loading' | 'error' {
    if (this.localSessionIds.has(id)) return 'available';
    if (this.missing.has(id)) return 'missing';
    if (this.sessionsStatus === 'error') return 'error';
    if (this.saved.has(id) || this.sessions.some((row) => row.id === id)) return 'available';
    if (this.sessionsStatus !== 'ready') return 'loading';
    return this.persistent ? 'lookup' : 'missing';
  }

  async loadSessions(): Promise<void> {
    if (this.disposed || this.sessionsStatus === 'loading') return;
    this.sessionsStatus = 'loading';
    this.sessionsError = null;
    const watch =
      this.listWatch ??
      new HistoryWatch<ChatSessionsSnapshot>((page) => {
        runInAction(() => {
          if (page) this.applyList(page);
          else {
            this.syncHistoryIdentity();
            this.historyUnavailable();
          }
        });
      });
    const revision = watch.revision;
    try {
      if (!this.listWatch && this.source.subscribeSessions) {
        watch.subscribe((listener) => this.source.subscribeSessions!(listener));
      }
      this.listWatch = watch;
      if (this.source.listSessionPage) {
        const page = await this.source.listSessionPage();
        if (revision === watch.revision) runInAction(() => this.applyList(page));
      } else {
        const rows = await this.source.listSessions();
        if (revision === watch.revision) runInAction(() => this.replaceList(rows));
      }
    } catch {
      if (revision === watch.revision) runInAction(() => this.historyUnavailable());
    }
  }

  private syncHistoryIdentity(): void {
    const next = this.source.historyIdentity;
    if (next === undefined || this.historyIdentity === next) return;
    const previous = this.historyIdentity;
    this.historyIdentity = next;
    this.study.setConnectionIdentity(next);
    this.tutorPrograms.setConnectionIdentity(next);
    if (previous !== undefined) {
      this.tutorAccessStates.clear();
      for (const modelId of Array.from(this.tutorAccessTokens.keys())) {
        this.tutorAccessTokens.set(modelId, (this.tutorAccessTokens.get(modelId) ?? 0) + 1);
      }
    }
    if (previous === undefined) return;
    // Same-daemon recovery preserves drafts. A different daemon can reuse every saved id.
    for (const id of this.saved.keys()) this.forgetSession(id, false);
    for (const id of this.sessionData.keys()) {
      if (!this.localSessionIds.has(id) || this.transcripts.has(id)) this.forgetSession(id, false);
    }
    this.exercises.clearAll();
    this.missing.clear();
    this.failedTurns.clear();
    this.deleteError = null;
    this.olderSessionsError = null;
    this.loadingOlderSessions = false;
    this.historyUnavailable();
    for (const [id, pending] of this.pendingSends) {
      this.recordSendFailure(id, pending, undefined);
      this.finishPendingSend(id, pending, false);
      pending.controller.abort();
    }
  }

  private historyUnavailable(): void {
    this.sessionsStatus = 'error';
    this.sessionsError = SHELL_SESSIONS_ERROR;
    this.sessions = this.sessions.filter((row) => this.localSessionIds.has(row.id));
    this.hasOlderSessions = false;
  }

  private replaceList(rows: readonly ShellSessionSummary[]): void {
    if (!this.persistent) {
      for (const row of rows) this.localSessionIds.delete(row.id);
    }
    const locals = this.sessions.filter((row) => this.localSessionIds.has(row.id));
    this.sessions = locals.length ? [...locals, ...rows] : rows;
    this.sessionsStatus = 'ready';
    this.sessionsError = null;
  }

  private applyList(page: ChatSessionsSnapshot): void {
    this.syncHistoryIdentity();
    const adopted: string[] = [];
    const ids = new Set<string>();
    for (const summary of page.sessions) {
      ids.add(summary.id);
      if (this.localSessionIds.delete(summary.id)) adopted.push(summary.id);
      this.rememberSummary(summary);
    }
    this.reconcileSessionPage(page, ids);
    this.hasOlderSessions = page.hasOlder;
    if (!page.hasOlder) this.olderSessionsError = null;
    for (const id of adopted) {
      if (!this.transcripts.has(id)) void this.loadSession(id);
    }
  }

  private reconcileSessionPage(page: ChatSessionsSnapshot, ids: ReadonlySet<string>): void {
    // A gap reset can drop older pages without deleting the sessions or their drafts.
    for (const id of this.saved.keys()) {
      if (ids.has(id)) continue;
      if (!page.hasOlder) this.forgetSession(id, false);
      else if (!this.sessionData.has(id)) this.saved.delete(id);
    }
    this.replaceList(page.sessions);
    const active = this.activeSessionId;
    if (active && !ids.has(active) && page.hasOlder) {
      const outsidePage = this.saved.get(active);
      if (outsidePage) this.sessions = [...this.sessions, outsidePage];
    }
  }

  private rememberSummary(summary: ChatSessionSummary): void {
    const { id } = summary;
    const previous = this.saved.get(id);
    const activeStepChanged =
      previous === undefined
        ? summary.activeStepId !== undefined
        : previous.activeStepId !== summary.activeStepId;
    this.missing.delete(id);
    this.saved.set(id, summary);
    if (!this.selecting.has(id)) this.modelSelections.set(id, savedSelection(summary));
    const entry = this.sessionData.get(id);
    if (entry && entry.contextUsedTokens !== (summary.contextUsedTokens ?? null)) {
      this.patchSession(id, { contextUsedTokens: summary.contextUsedTokens ?? null });
    }
    if (activeStepChanged && !this.disposed) void this.study.ensureGlobal(true);
  }

  private upsertSaved(summary: ChatSessionSummary): void {
    const previous = this.saved.get(summary.id);
    if (previous && previous.lastActivityAt > summary.lastActivityAt) return;
    this.localSessionIds.delete(summary.id);
    this.rememberSummary(summary);
    const rows = this.sessions.filter((row) => row.id !== summary.id);
    const index = rows.findIndex((row) => {
      const saved = this.saved.get(row.id);
      return saved && saved.lastActivityAt < summary.lastActivityAt;
    });
    rows.splice(index < 0 ? rows.length : index, 0, summary);
    this.sessions = rows;
  }

  async loadOlderSessions(): Promise<void> {
    const watch = this.listWatch;
    if (
      !watch ||
      !this.hasOlderSessions ||
      this.loadingOlderSessions ||
      !this.source.loadOlderSessions
    )
      return;
    const revision = watch.revision;
    this.loadingOlderSessions = true;
    this.olderSessionsError = null;
    try {
      const page = await this.source.loadOlderSessions();
      if (revision === watch.revision) runInAction(() => this.applyList(page));
    } catch {
      if (this.listWatch === watch)
        runInAction(() => {
          this.olderSessionsError = 'Older sessions could not be loaded. Try again.';
        });
    } finally {
      if (this.listWatch === watch)
        runInAction(() => {
          this.loadingOlderSessions = false;
        });
    }
  }

  setWorkspaceMounted(mounted: boolean, routeId: string | null): void {
    // Sidebar selection can activate the next route before the previous effect cleans up.
    if (!mounted && routeId !== this.activeSessionId) return;
    this.workspaceMounted = mounted;
    if (!mounted && routeId) this.releaseInactiveTranscript(routeId);
  }

  private activateSession(id: string): void {
    const previous = this.activeSessionId;
    this.activeSessionId = id;
    if (previous && previous !== id) this.releaseInactiveTranscript(previous);
  }

  private needsTranscript(id: string): boolean {
    return (this.workspaceMounted && this.activeSessionId === id) || this.pendingSends.has(id);
  }

  /** Saved pages are route-scoped; drafts, failure ownership and reasoning belong to the window. */
  private releaseInactiveTranscript(id: string): void {
    if (this.disposed || !this.persistent || this.needsTranscript(id)) return;
    const watch = this.transcripts.get(id);
    const entry = this.entryFor(id);
    if (!watch && entry.messages.length === 0) return;
    this.transcripts.delete(id);
    watch?.close();
    const attachments = this.transcriptAttachments(id);
    this.acceptedAttachments.delete(id);
    this.patchSession(id, {
      messages: EMPTY_MESSAGES,
      status: 'idle',
      error: null,
      hasOlder: false,
      loadingOlder: false,
      olderError: null,
    });
    if (attachments.length) this.releaseUnowned(attachments);
  }

  async selectSession(id: string): Promise<void> {
    if (this.disposed) return;
    this.activateSession(id);
    const modelId = this.modelSelectionFor(id).modelId;
    if (modelId !== undefined) void this.ensureTutorAccess(modelId);
    if (
      this.entryFor(id).status !== 'ready' ||
      (this.isSavedSession(id) && !this.transcripts.has(id))
    ) {
      await this.loadSession(id);
    }
  }

  async loadSession(id: string): Promise<void> {
    const status = this.entryFor(id).status;
    if (this.disposed || status === 'loading' || (this.persistent && !this.needsTranscript(id)))
      return;
    if (status !== 'ready') this.patchSession(id, { status: 'loading', error: null });
    const watch: HistoryWatch<WorkspaceSession> =
      this.transcripts.get(id) ??
      new HistoryWatch<WorkspaceSession>((session, error) => {
        runInAction(() => {
          this.syncHistoryIdentity();
          if (this.transcripts.get(id) !== watch) return;
          if (session) this.applySession(session);
          else this.sessionFailed(id, error);
        });
      });
    const revision = watch.revision;
    try {
      if (!this.transcripts.has(id)) {
        this.transcripts.set(id, watch);
        if (this.source.subscribeSession)
          watch.subscribe((listener) => this.source.subscribeSession!(id, listener));
      }
      if (revision !== watch.revision) return;
      const session = await this.source.loadSession(id);
      if (revision === watch.revision) runInAction(() => this.applySession(session));
    } catch (error) {
      if (revision === watch.revision) runInAction(() => this.sessionFailed(id, error));
    }
  }

  private sessionFailed(id: string, error: unknown): void {
    if (missingSession(error)) this.forgetSession(id);
    else this.patchSession(id, { status: 'error', error: SHELL_SESSION_ERROR });
  }

  private applySession(session: WorkspaceSession): void {
    const { id, messages, summary } = session;
    const pending = this.pendingSends.get(id);
    const committed =
      pending?.turn && messages.some((row) => row.id === pending.turn?.assistantMessageId);
    if (pending && committed && !pending.committed) {
      pending.committed = true;
      this.rememberReasoning(id, pending);
      this.finishTurnStream(pending.stream);
      // Explicit Stop holds the source until cancel is acknowledged, even if sync wins.
      if (!pending.controller.signal.aborted) {
        this.finishPendingSend(id, pending, false);
        pending.controller.abort('committed');
      }
    }
    this.reconcileFailedTurn(id, messages);
    const replaced = this.transcriptAttachments(id);
    this.acceptedAttachments.delete(id);
    if (summary) {
      const current = this.saved.get(id);
      if (!current || current.lastActivityAt < summary.lastActivityAt) this.upsertSaved(summary);
    } else this.upsertSummary(id, session.title);
    const reasoning = this.localReasoning.get(id);
    this.patchSession(id, {
      messages: reasoning
        ? messages.map((row) => {
            const text = reasoning.get(row.id);
            return text ? { ...row, reasoning: text } : row;
          })
        : messages,
      status: 'ready',
      error: null,
      ...(committed
        ? {
            pendingMessage: null,
            streamingMessage: null,
            failedSubmission: null,
            restoredFailure: false,
            sendError: null,
          }
        : {}),
      hasOlder: session.hasOlder ?? false,
      olderError: null,
      contextUsedTokens: this.saved.get(id)?.contextUsedTokens ?? session.contextUsedTokens ?? null,
    });
    this.releaseUnowned(replaced);
    if (pending && committed && pending.controller.signal.reason !== 'stop')
      this.releaseUnowned(pending.attachments);
    this.study.applySnapshot(id, session);
    this.tutorPrograms.applyProgramSnapshot(id, session.program);
    const selected = this.modelSelections.get(id)?.modelId ?? this.saved.get(id)?.modelId;
    if (selected !== undefined) void this.ensureTutorAccess(selected);
    this.releaseInactiveTranscript(id);
  }

  async loadOlderMessages(id: string): Promise<void> {
    const watch = this.transcripts.get(id);
    const entry = this.entryFor(id);
    if (!watch || !entry.hasOlder || entry.loadingOlder || !this.source.loadOlderMessages) return;
    const revision = watch.revision;
    this.patchSession(id, { loadingOlder: true, olderError: null });
    try {
      const session = await this.source.loadOlderMessages(id);
      if (revision === watch.revision) runInAction(() => this.applySession(session));
    } catch (error) {
      if (this.transcripts.get(id) === watch)
        runInAction(() => {
          if (missingSession(error)) this.forgetSession(id);
          else
            this.patchSession(id, { olderError: 'Older messages could not be loaded. Try again.' });
        });
    } finally {
      if (this.transcripts.get(id) === watch)
        runInAction(() => this.patchSession(id, { loadingOlder: false }));
    }
  }

  async deleteSession(id: string): Promise<boolean> {
    this.deleteError = null;
    if (this.disposed || !this.isSavedSession(id) || !this.source.deleteSession) return false;
    const identity = this.historyIdentity;
    const studyState = this.study.stateFor(id);
    if (studyState.pending !== null || studyState.confirmUncertain || this.exercises.isBusy(id)) {
      this.deleteError = STUDY_SESSION_DELETE_BLOCKED_ERROR;
      return false;
    }
    if (this.isBusy(id)) {
      this.deleteError = SHELL_BUSY_REASON;
      return false;
    }
    try {
      await this.source.deleteSession(id);
      if (this.disposed || identity !== this.historyIdentity) return false;
      runInAction(() => this.forgetSession(id));
      return true;
    } catch (error) {
      if (!this.disposed && identity === this.historyIdentity)
        runInAction(() => {
          this.deleteError = workspaceSendReason(error, DELETE_ERROR);
        });
      return false;
    }
  }

  private transcriptAttachments(id: string): ComposerAttachment[] {
    const items = [...(this.acceptedAttachments.get(id)?.values() ?? [])];
    for (const message of this.entryFor(id).messages) {
      if (message.attachments) items.push(...message.attachments);
    }
    return items;
  }

  private forgetSession(id: string, removeRow = true): void {
    const removed = this.transcriptAttachments(id);
    removed.push(
      ...this.attachmentsFor(id),
      ...(this.entryFor(id).failedSubmission?.attachments ?? []),
    );
    const pending = this.pendingSends.get(id);
    if (pending) {
      removed.push(...pending.attachments);
      this.finishTurnStream(pending.stream, true);
      this.finishPendingSend(id, pending, false);
      pending.controller.abort();
    }
    for (const message of this.entryFor(id).messages) this.reasoningExpansion.delete(message.id);
    for (const messageId of this.localReasoning.get(id)?.keys() ?? [])
      this.reasoningExpansion.delete(messageId);
    this.transcripts.get(id)?.close();
    this.transcripts.delete(id);
    this.saved.delete(id);
    this.localSessionIds.delete(id);
    this.missing.add(id);
    if (removeRow) this.sessions = this.sessions.filter((row) => row.id !== id);
    if (this.activeSessionId === id) this.activeSessionId = null;
    this.modelSelections.delete(id);
    this.selecting.delete(id);
    this.drafts.delete(id);
    this.draftRevisions.delete(id);
    this.composerIntents.delete(id);
    const wasGlobalActive = this.study.globalActiveSession?.id === id;
    this.study.clearSession(id);
    this.exercises.clearSession(id);
    this.tutorPrograms.clearSession(id);
    this.tutorConfirmErrors.delete(id);
    this.tutorConfirmBusy.delete(id);
    if (wasGlobalActive && !this.disposed) void this.study.ensureGlobal(true);
    this.failedTurns.delete(id);
    this.localReasoning.delete(id);
    this.sessionAttachments.delete(id);
    this.acceptedAttachments.delete(id);
    this.sessionData.delete(id);
    this.releaseUnowned(removed);
  }

  newSession(): string {
    const id = this.nextLocalSessionId();
    this.sessions = [{ id, title: NEW_SESSION_TITLE, busy: false }, ...this.sessions];
    this.patchSession(id, { status: 'ready', busy: false });
    this.activateSession(id);
    return id;
  }

  async forkSession(sourceSessionId: string, messageId: string): Promise<string | null> {
    if (this.disposed) return null;
    if (!this.persistent) return this.forkLocal(sourceSessionId, messageId);
    this.patchSession(sourceSessionId, { actionError: null });
    if (!this.isSavedSession(sourceSessionId) || !this.source.forkSession) {
      this.patchSession(sourceSessionId, { actionError: FORK_ERROR });
      return null;
    }
    const identity = this.historyIdentity;
    try {
      const fork = await this.source.forkSession({ sessionId: sourceSessionId, messageId });
      if (this.disposed || identity !== this.historyIdentity) return null;
      runInAction(() => this.upsertSaved(fork));
      if (this.activeSessionId !== sourceSessionId) return null;
      void this.selectSession(fork.id);
      return fork.id;
    } catch {
      if (
        !this.disposed &&
        identity === this.historyIdentity &&
        this.isSavedSession(sourceSessionId)
      )
        runInAction(() => this.patchSession(sourceSessionId, { actionError: FORK_ERROR }));
      return null;
    }
  }

  private forkLocal(sourceSessionId: string, messageId: string): string | null {
    const source = this.entryFor(sourceSessionId);
    const messageIndex = source.messages.findIndex((message) => message.id === messageId);
    if (messageIndex < 0) return null;
    const summary = this.sessions.find((session) => session.id === sourceSessionId);
    const sourceTitle = summary?.title ?? NEW_SESSION_TITLE;
    const id = this.nextLocalSessionId();
    const title = `${BRANCH_TITLE_PREFIX}${sourceTitle}`;
    const forkSummary: ShellSessionSummary =
      summary?.goal === undefined
        ? { id, title, busy: false }
        : { id, title, busy: false, goal: summary.goal };
    this.sessions = [forkSummary, ...this.sessions];
    this.patchSession(id, {
      messages: source.messages.slice(0, messageIndex + 1),
      status: 'ready',
      busy: false,
      error: null,
      sendError: null,
      failedSubmission: null,
      restoredFailure: false,
      contextUsedTokens: null,
    });
    const selection = this.modelSelectionFor(sourceSessionId);
    if (selection.modelId !== undefined) this.modelSelections.set(id, { ...selection });
    this.activateSession(id);
    return id;
  }

  draftFor(sessionId: string): string {
    return this.drafts.get(sessionId) ?? '';
  }

  setDraft(sessionId: string, text: string): void {
    this.setDraftValue(sessionId, text);
    this.bumpDraftRevision(sessionId);
  }

  setHomeDraft(text: string): void {
    this.homeDraft = text;
    this.homeCommandError = null;
  }

  attachmentsFor(sessionId: string): readonly ComposerAttachment[] {
    return this.sessionAttachments.get(sessionId) ?? EMPTY_ATTACHMENTS;
  }

  setAttachments(sessionId: string, items: readonly ComposerAttachment[]): void {
    const previous = this.attachmentsFor(sessionId);
    this.setAttachmentsValue(sessionId, items);
    this.bumpDraftRevision(sessionId);
    this.releaseUnowned(previous);
  }

  setHomeAttachments(items: readonly ComposerAttachment[]): void {
    const previous = this.homeAttachments;
    this.homeAttachments = items.length === 0 ? EMPTY_ATTACHMENTS : [...items];
    this.releaseUnowned(previous);
  }

  updateDraft(text: string): void {
    if (this.activeSessionId === null) this.setHomeDraft(text);
    else this.setDraft(this.activeSessionId, text);
  }

  private intentStepKey(step: StudyStep): string {
    if (step.exercise === undefined) return step.id;
    return [step.id, step.exercise.index, step.exercise.stage, step.exercise.part].join('\u0000');
  }

  composerIntentFor(sessionId: string | null): ComposerIntent {
    if (sessionId === null) return 'ask';
    const step = this.study.activeStepFor(sessionId);
    if (step === null || !this.stepAcceptsAnswer(step)) return 'ask';
    const stored = this.composerIntents.get(sessionId);
    if (stored !== undefined && stored.stepId === this.intentStepKey(step)) return stored.intent;
    return 'answer';
  }

  setComposerIntent(sessionId: string | null, intent: ComposerIntent): void {
    if (this.disposed || sessionId === null) return;
    const step = this.study.activeStepFor(sessionId);
    if (step === null) return;
    if (intent === 'answer' && !this.stepAcceptsAnswer(step)) return;
    this.composerIntents.set(sessionId, { intent, stepId: this.intentStepKey(step) });
  }

  composerDraftFor(sessionId: string | null): string {
    if (sessionId === null) return this.homeDraft;
    const step = this.study.activeStepFor(sessionId);
    if (step !== null && step.exercise !== undefined) {
      if (this.composerIntentFor(sessionId) === 'answer' && isActiveExerciseStep(step)) {
        return this.exercises.draftFor(sessionId, step);
      }
      return this.draftFor(sessionId);
    }
    if (this.composerIntentFor(sessionId) === 'answer' && step !== null) {
      return this.study.answerDraftFor(sessionId, step.id);
    }
    return this.draftFor(sessionId);
  }

  updateComposerDraft(text: string): void {
    const id = this.activeSessionId;
    if (id === null) {
      this.setHomeDraft(text);
      return;
    }
    const step = this.study.activeStepFor(id);
    if (step !== null && step.exercise !== undefined) {
      if (this.composerIntentFor(id) === 'answer' && isActiveExerciseStep(step)) {
        this.exercises.setComposerDraft(id, step, text);
        return;
      }
      this.setDraft(id, text);
      return;
    }
    if (this.composerIntentFor(id) === 'answer' && step !== null) {
      this.study.setAnswerDraft(id, step.id, text);
      return;
    }
    this.setDraft(id, text);
  }

  learningSelectionFor(sessionId: string, step: StudyStep): readonly string[] {
    return this.study.learningSelectionFor(sessionId, step);
  }

  selectLearningAnswer(sessionId: string, selection: readonly string[]): void {
    if (this.disposed) return;
    const step = this.study.activeStepFor(sessionId);
    if (step === null || !this.stepAcceptsAnswer(step)) return;
    const state = this.study.stateFor(sessionId);
    if (state.pending !== null || state.confirmUncertain) return;
    this.study.setLearningSelection(sessionId, step, selection);
  }

  learningWidgetsFor(sessionId: string): readonly string[] {
    if (this.disposed) return EMPTY_LEARNING_WIDGETS;
    const step = this.study.activeStepFor(sessionId);
    return this.availableLearningWidgetsFor(
      step?.tutorRequest?.modelId ?? this.modelSelectionFor(sessionId).modelId,
    );
  }

  learningInteractionFor(sessionId: string): LearningInteraction | null {
    if (this.disposed) return null;
    const active = this.study.activeStepFor(sessionId);
    const activeDocument =
      active !== null && learningDocumentOfStep(active) !== undefined ? active : null;
    let step: StudyStep | null = activeDocument;
    if (step === null) {
      const messages = this.messagesFor(sessionId);
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message === undefined || message.role !== 'study' || message.step === undefined) {
          continue;
        }
        const candidate = message.step as StudyStep;
        if (learningDocumentOfStep(candidate) !== undefined) {
          step = candidate;
          break;
        }
      }
    }
    if (step === null) return null;
    const acceptsAnswer = activeDocument !== null && this.stepAcceptsAnswer(activeDocument);
    const selection = acceptsAnswer
      ? this.study.learningSelectionFor(sessionId, step)
      : [...(step.selection ?? [])];
    const modelId = step.tutorRequest?.modelId ?? this.modelSelectionFor(sessionId).modelId;
    return {
      stepId: step.id,
      revision: step.revision,
      selection,
      onSelect: (ids) => this.selectLearningAnswer(sessionId, ids),
      onHint: () => this.requestLearningHint(sessionId),
      widgets: this.availableLearningWidgetsFor(modelId),
      disabled: !acceptsAnswer || this.learningInteractionDisabledFor(sessionId),
    };
  }

  learningInteractionDisabledFor(sessionId: string): boolean {
    if (this.disposed) return true;
    const step = this.study.activeStepFor(sessionId);
    if (
      step === null ||
      learningDocumentOfStep(step) === undefined ||
      !this.stepAcceptsAnswer(step)
    ) {
      return true;
    }
    const state = this.study.stateFor(sessionId);
    if (state.pending !== null || state.confirmUncertain) return true;
    if (this.learningSource !== null && this.learningSource.status !== 'ready') return true;
    return this.isBusy(sessionId);
  }

  requestLearningHint(sessionId: string): void {
    if (this.disposed) return;
    const step = this.study.activeStepFor(sessionId);
    if (step === null || step.exercise !== undefined) return;
    if (learningDocumentOfStep(step) === undefined) return;
    this.setComposerIntent(sessionId, 'ask');
    if (this.draftFor(sessionId).trim().length === 0) {
      this.setDraft(sessionId, LEARNING_HINT_REQUEST_DRAFT);
    }
  }

  private exerciseUnavailableReason(): string | null {
    if (this.source.exerciseAction === undefined || this.source.exerciseConnected === false) {
      return EXERCISE_UNAVAILABLE_ERROR;
    }
    return null;
  }

  async exerciseAction(action: ExerciseAction): Promise<ExerciseResult> {
    if (this.disposed) throw new Error(EXERCISE_UNAVAILABLE_ERROR);
    const target = this.source.exerciseAction;
    if (target === undefined || this.source.exerciseConnected === false) {
      throw new Error(EXERCISE_UNAVAILABLE_ERROR);
    }
    const identity = this.historyIdentity;
    const result = await target.call(this.source, action);
    if (this.disposed) return result;
    if (
      identity !== undefined &&
      this.historyIdentity !== undefined &&
      identity !== this.historyIdentity
    ) {
      return result;
    }
    runInAction(() => this.adoptExerciseResult(action, result));
    return result;
  }

  private adoptExerciseResult(action: ExerciseAction, result: ExerciseResult): void {
    const fromHome = this.activeSessionId === null;
    const homeSelection = fromHome
      ? this.normalizedSelection(this.activeModelSelection)
      : EMPTY_SELECTION;
    const step = result.step;
    if (step === undefined) {
      if (result.session !== undefined) this.adoptStudySummary(result.session);
      return;
    }
    const sessionId = step.sessionId;
    const knownSession =
      this.isSavedSession(sessionId) || this.sessions.some((row) => row.id === sessionId);
    this.study.applyExerciseResult(sessionId, result, {
      global: action.kind === 'start' || action.kind === 'test',
    });
    if (fromHome && !knownSession && homeSelection.modelId !== undefined) {
      void this.selectModel(sessionId, homeSelection);
      if (this.homeSelection.modelId !== undefined) this.homeSelection = EMPTY_SELECTION;
    }
    if (
      result.session === undefined &&
      !this.isSavedSession(sessionId) &&
      !this.sessions.some((row) => row.id === sessionId)
    ) {
      this.localSessionIds.add(sessionId);
      this.sessions = [
        { id: sessionId, title: step.title || NEW_SESSION_TITLE, busy: false },
        ...this.sessions,
      ];
      if (!this.sessionData.has(sessionId)) {
        this.patchSession(sessionId, { status: 'ready', busy: false });
      }
    }
    if (step.phase === 'completed' && this.learningSource !== null) {
      void this.study.refreshLearning();
    }
  }

  exerciseControlsFor(sessionId: string): ExerciseControls | undefined {
    if (this.disposed) return undefined;
    const step = this.study.activeStepFor(sessionId);
    if (step === null || !isActiveExerciseStep(step)) return undefined;
    return this.exercises.controlsFor(sessionId, step);
  }

  exerciseDisabledReasonFor(sessionId: string): string | null {
    if (this.disposed) return EXERCISE_UNAVAILABLE_ERROR;
    const unavailable = this.exerciseUnavailableReason();
    if (unavailable !== null) return unavailable;
    if (this.study.stateFor(sessionId).pending !== null) return STUDY_PENDING_DISABLED_REASON;
    return null;
  }

  exerciseBusyFor(sessionId: string): boolean {
    return this.exercises.isBusy(sessionId);
  }

  exerciseErrorFor(
    sessionId: string,
    step: StudyStep,
  ): (ExerciseNotice & { readonly stepId: string }) | null {
    const notice = this.exercises.errorFor(sessionId, step);
    return notice === null ? null : { ...notice, stepId: step.id };
  }

  exerciseNoticeFor(
    sessionId: string,
    step: StudyStep,
  ): (ExerciseNotice & { readonly stepId: string }) | null {
    const notice = this.exercises.noticeFor(sessionId, step);
    return notice === null ? null : { ...notice, stepId: step.id };
  }

  private availableLearningWidgetsFor(modelId: string | undefined): readonly string[] {
    if (modelId === undefined) return EMPTY_LEARNING_WIDGETS;
    const access = this.tutorAccessStates.get(modelId)?.access;
    if (access === undefined || access === null || !access.available || !access.enabled) {
      return EMPTY_LEARNING_WIDGETS;
    }
    const granted = access.widgets;
    if (!Array.isArray(granted) || granted.length === 0) return EMPTY_LEARNING_WIDGETS;
    const supported = learningWidgets.supported;
    if (!Array.isArray(supported) || supported.length === 0) return EMPTY_LEARNING_WIDGETS;
    const allowed = new Set(granted);
    return supported.filter((id) => allowed.has(id));
  }

  private learningDocumentSpecialistsSupported(sessionId: string, step: StudyStep): boolean {
    const document = learningDocumentOfStep(step);
    if (document === undefined) return false;
    const modelId = step.tutorRequest?.modelId ?? this.modelSelectionFor(sessionId).modelId;
    const available = this.availableLearningWidgetsFor(modelId);
    return document.blocks.every((block) => {
      const widgetId = learningBlockWidgetId(block);
      return widgetId === undefined || available.includes(widgetId);
    });
  }

  private learningResponseStructuredSupported(
    sessionId: string,
    step: StudyStep,
    response: LearningResponseBlock,
  ): boolean {
    return (
      isLearningSelectionBlock(response) &&
      this.learningDocumentSpecialistsSupported(sessionId, step)
    );
  }

  private answerGate(sessionId: string): AnswerIntentGate {
    if (this.learningSource && this.learningSource.status !== 'ready') {
      return { canSubmit: false, submitReason: 'Reconnect to continue.' };
    }
    const state = this.study.stateFor(sessionId);
    if (state.pending !== null) {
      return {
        canSubmit: false,
        submitReason: state.pending === 'answer' ? null : STUDY_PENDING_DISABLED_REASON,
      };
    }
    if (state.confirmUncertain) {
      return { canSubmit: false, submitReason: STUDY_CONFIRM_UNRESOLVED_REASON };
    }
    return { canSubmit: true, submitReason: null };
  }

  private answerIntentWithCheck(
    base: AnswerIntentBase,
    gate: AnswerIntentGate,
    check: AnswerIntentCheck,
  ): ComposerAnswerIntent {
    const invalidReason = gate.canSubmit ? (check.invalidReason ?? null) : null;
    const submitReason = invalidReason ?? gate.submitReason;
    return {
      ...base,
      canSubmit: gate.canSubmit && invalidReason === null,
      ...(submitReason !== null ? { submitReason } : {}),
      ...(check.structured === true ? { structured: true } : {}),
      label: check.label,
    };
  }

  private limitedAnswerIntent(
    base: AnswerIntentBase,
    gate: AnswerIntentGate,
    draft: string,
    limit: number,
    label: string,
  ): ComposerAnswerIntent {
    return this.answerIntentWithCheck(base, gate, {
      label,
      invalidReason:
        draft.length > limit ? `Keep your answer to ${limit} characters or fewer.` : null,
    });
  }

  private generatedAnswerIntent(
    sessionId: string,
    step: StudyStep,
    base: AnswerIntentBase,
    gate: AnswerIntentGate,
    draft: string,
  ): ComposerAnswerIntent | null {
    const response = learningResponseBlockOfStep(step);
    if (response === undefined) return null;
    if (isLearningSelectionBlock(response)) {
      if (this.learningResponseStructuredSupported(sessionId, step, response)) {
        const complete =
          learningSelectionAnswer(step, this.study.learningSelectionFor(sessionId, step)) !==
          undefined;
        return this.answerIntentWithCheck(base, gate, {
          structured: true,
          label: response.label,
          invalidReason: complete ? null : STUDY_SELECTION_REQUIRED_REASON,
        });
      }
      return this.limitedAnswerIntent(base, gate, draft, LEARNING_ANSWER_MAX_LENGTH, 'Answer');
    }
    return this.limitedAnswerIntent(
      base,
      gate,
      draft,
      learningTextLimitOfBlock(response),
      response.label,
    );
  }

  private exerciseAnswerIntent(sessionId: string, step: StudyStep): ComposerAnswerIntent | null {
    if (!isActiveExerciseStep(step) || step.exercise === undefined) return null;
    const state = this.exercises.answerIntentState(sessionId, step);
    if (state === null) return null;
    return {
      stepId: step.id,
      title: step.title,
      mode: step.mode,
      required: state.required,
      ...(state.structured ? { structured: true } : {}),
      ...(state.label === undefined ? {} : { label: state.label }),
      canSubmit: state.canSubmit,
      ...(state.submitReason === null ? {} : { submitReason: state.submitReason }),
    };
  }

  answerIntentFor(sessionId: string): ComposerAnswerIntent | null {
    if (this.disposed) return null;
    const step = this.study.activeStepFor(sessionId);
    if (step === null || step.readOnly === true || !this.stepAcceptsAnswer(step)) return null;
    if (step.exercise !== undefined) return this.exerciseAnswerIntent(sessionId, step);
    const gate = this.answerGate(sessionId);
    const draft = this.study.answerDraftFor(sessionId, step.id);
    const base: AnswerIntentBase = {
      stepId: step.id,
      title: step.title,
      mode: step.mode,
      required: step.mode === 'recall' || step.tutorRequest !== undefined,
    };
    if (learningDocumentOfStep(step) !== undefined) {
      return this.generatedAnswerIntent(sessionId, step, base, gate, draft);
    }
    let { canSubmit, submitReason } = gate;
    if (canSubmit && draft.length > STUDY_STEP_ANSWER_MAX_LENGTH) {
      canSubmit = false;
      submitReason = `Keep your answer to ${STUDY_STEP_ANSWER_MAX_LENGTH} characters or fewer.`;
    } else if (canSubmit && step.answer !== undefined && !draft.trim()) {
      submitReason = 'Rate your answer above or send a revision.';
    }
    return {
      ...base,
      canSubmit,
      ...(submitReason !== null ? { submitReason } : {}),
    };
  }

  sendingAnswerFor(sessionId: string): boolean {
    return (
      this.study.stateFor(sessionId).pending === 'answer' || this.exercises.isSubmitting(sessionId)
    );
  }

  private reviewTargetStep(sessionId: string): StudyStep | null {
    if (this.disposed) return null;
    const step = this.study.activeStepFor(sessionId);
    if (
      step === null ||
      step.exercise !== undefined ||
      step.readOnly === true ||
      !this.stepAcceptsAnswer(step)
    ) {
      return null;
    }
    return step;
  }

  /**
   * Encoded route id for an explicitly requested paid answer review, or undefined when no
   * authorized tutor model is available. A bound tutor question keeps its originating model.
   */
  reviewModelIdFor(sessionId: string): string | undefined {
    const step = this.reviewTargetStep(sessionId);
    if (step === null) return undefined;
    const selection = this.modelSelectionFor(sessionId);
    const modelId = selection.modelId;
    if (modelId === undefined) return undefined;
    if (this.modelReasonForSelection(selection) !== null) return undefined;
    if (!this.tutorEnabledForSelection(selection)) return undefined;
    if (step.tutorRequest !== undefined && step.tutorRequest.modelId !== modelId) return undefined;
    if (learningDocumentOfStep(step) !== undefined) {
      const response = learningResponseBlockOfStep(step);
      if (response === undefined) return undefined;
      if (
        isLearningSelectionBlock(response) &&
        !this.learningResponseStructuredSupported(sessionId, step, response)
      ) {
        return undefined;
      }
      if (!this.learningDocumentSpecialistsSupported(sessionId, step)) return undefined;
    }
    return modelId;
  }

  private tutorAccessSourceAvailable(): boolean {
    return this.source.getTutorAccess !== undefined && this.source.setTutorAccess !== undefined;
  }

  private tutorConnectionReady(): boolean {
    if (!this.tutorAccessSourceAvailable()) return false;
    return this.source.tutorConnected ?? true;
  }

  private tutorIdentity(): string | undefined {
    return this.historyIdentity ?? this.source.historyIdentity;
  }

  tutorAccessFor(modelId: string | undefined): TutorAccess | null {
    if (modelId === undefined) return null;
    const state = this.tutorAccessStates.get(modelId);
    if (state?.access !== undefined && state.access !== null) return state.access;
    if (!this.tutorAccessSourceAvailable()) return null;
    if (!this.tutorConnectionReady()) {
      return { enabled: false, available: false, reason: TUTOR_PROGRAM_DISCONNECTED_ERROR };
    }
    return null;
  }

  tutorAccessLoadingFor(modelId: string | undefined): boolean {
    if (modelId === undefined) return false;
    const state = this.tutorAccessStates.get(modelId);
    if (state !== undefined) return state.loading;
    return this.tutorAccessSourceAvailable() && this.tutorConnectionReady();
  }

  tutorAccessBusyFor(modelId: string | undefined): boolean {
    if (modelId === undefined) return false;
    return this.tutorAccessStates.get(modelId)?.busy === true;
  }

  tutorAccessErrorFor(modelId: string | undefined): string | null {
    if (modelId === undefined) return null;
    return this.tutorAccessStates.get(modelId)?.error ?? null;
  }

  tutorEnabledForSelection(selection: ModelSelection): boolean {
    const modelId = selection.modelId;
    if (modelId === undefined) return false;
    const access = this.tutorAccessStates.get(modelId)?.access;
    return access !== undefined && access !== null && access.available && access.enabled;
  }

  tutorActionDisabledReason(sessionId?: string | null): string | null {
    const id = sessionId === undefined ? this.activeSessionId : sessionId;
    const busy = this.tutorSessionBusyReason(id);
    if (busy !== null) return busy;
    const selection = id === null ? this.activeModelSelection : this.modelSelectionFor(id);
    const modelReason = this.modelReasonForSelection(selection);
    if (modelReason !== null) return modelReason;
    if (!this.tutorConnectionReady()) return TUTOR_PROGRAM_CONNECT_REASON;
    return this.tutorAccessRestriction(selection.modelId);
  }

  private tutorSessionBusyReason(id: string | null): string | null {
    if (this.disposed) return SHELL_BUSY_REASON;
    if (id === null) {
      return this.homeSubmitting || this.studyHomeBusy ? SHELL_BUSY_REASON : null;
    }
    if (this.isBusy(id)) return SHELL_BUSY_REASON;
    if (this.study.stateFor(id).pending !== null) return STUDY_PENDING_DISABLED_REASON;
    return null;
  }

  private tutorAccessRestriction(modelId: string | undefined): string | null {
    const error = this.tutorAccessErrorFor(modelId);
    if (error !== null) return error;
    const access = this.tutorAccessFor(modelId);
    if (access === null) {
      return this.tutorAccessLoadingFor(modelId) ? TUTOR_ACCESS_LOADING_REASON : null;
    }
    if (!access.available) return access.reason?.trim() || TUTOR_ACCESS_UNAVAILABLE_FALLBACK;
    if (!access.enabled) return TUTOR_ACCESS_OFF_REASON;
    return null;
  }

  private cachedTutorAccess(
    modelId: string,
    identity: string | undefined,
    force: boolean,
  ): { readonly handled: boolean; readonly access: TutorAccess | null } {
    const state = this.tutorAccessStates.get(modelId);
    if (state?.loading === true) return { handled: true, access: state.access };
    if (
      !force &&
      state?.access !== undefined &&
      state.access !== null &&
      state.loadedIdentity === identity
    ) {
      return { handled: true, access: state.access };
    }
    if (!this.tutorConnectionReady()) {
      return { handled: true, access: state?.access ?? null };
    }
    return { handled: false, access: null };
  }

  async ensureTutorAccess(modelId: string, force = false): Promise<TutorAccess | null> {
    if (this.disposed) return null;
    const getter = this.source.getTutorAccess;
    if (getter === undefined) return null;
    const existing = this.tutorAccessPromises.get(modelId);
    if (existing !== undefined) return existing;
    const identity = this.tutorIdentity();
    const state = this.tutorAccessStates.get(modelId);
    const cached = this.cachedTutorAccess(modelId, identity, force);
    if (cached.handled) return cached.access;
    const token = (this.tutorAccessTokens.get(modelId) ?? 0) + 1;
    this.tutorAccessTokens.set(modelId, token);
    this.tutorAccessStates.set(modelId, {
      access: state?.access ?? null,
      loading: true,
      busy: state?.busy ?? false,
      error: null,
      loadedIdentity: state?.loadedIdentity,
    });
    const request = this.loadTutorAccess(modelId, token, identity);
    this.tutorAccessPromises.set(modelId, request);
    try {
      return await request;
    } finally {
      if (this.tutorAccessPromises.get(modelId) === request) {
        this.tutorAccessPromises.delete(modelId);
      }
    }
  }

  private async loadTutorAccess(
    modelId: string,
    token: number,
    identity: string | undefined,
  ): Promise<TutorAccess | null> {
    const getter = this.source.getTutorAccess;
    if (getter === undefined) return null;
    try {
      const access = await getter.call(this.source, { modelId });
      if (this.disposed || this.tutorAccessTokens.get(modelId) !== token) return null;
      if (this.tutorIdentity() !== identity) return null;
      runInAction(() => {
        this.tutorAccessStates.set(modelId, {
          access,
          loading: false,
          busy: false,
          error: null,
          loadedIdentity: identity,
        });
      });
      return access;
    } catch (error) {
      if (this.disposed || this.tutorAccessTokens.get(modelId) !== token) return null;
      if (this.tutorIdentity() !== identity) return null;
      const message = this.tutorAccessFailureMessage(error, TUTOR_ACCESS_LOAD_FAILED_ERROR);
      runInAction(() => {
        this.tutorAccessStates.set(modelId, {
          access: this.tutorAccessStates.get(modelId)?.access ?? null,
          loading: false,
          busy: false,
          error: message,
          loadedIdentity: undefined,
        });
      });
      return null;
    }
  }

  private tutorAccessWaitFor(selection: ModelSelection): Promise<TutorAccess | null> | null {
    const modelId = selection.modelId;
    if (modelId === undefined) return null;
    if (!this.tutorAccessSourceAvailable() || !this.tutorConnectionReady()) return null;
    const state = this.tutorAccessStates.get(modelId);
    if (state !== undefined && !state.loading) return null;
    return this.ensureTutorAccess(modelId);
  }

  refreshTutorAccess(modelId: string): Promise<TutorAccess | null> {
    return this.ensureTutorAccess(modelId, true);
  }

  invalidateTutorAccess(): void {
    if (this.disposed) return;
    for (const modelId of Array.from(this.tutorAccessTokens.keys())) {
      this.tutorAccessTokens.set(modelId, (this.tutorAccessTokens.get(modelId) ?? 0) + 1);
    }
    this.tutorAccessStates.clear();
    this.tutorAccessPromises.clear();
    const modelId = this.activeModelSelection.modelId;
    if (modelId !== undefined && this.tutorConnectionReady()) {
      void this.ensureTutorAccess(modelId);
    }
  }

  async setTutorAccess(
    modelId: string,
    enabled: boolean,
    discoverWidgets?: boolean,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    if (this.disposed) return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
    const setter = this.source.setTutorAccess;
    if (setter === undefined) return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
    const previous = this.tutorAccessStates.get(modelId);
    if (previous?.busy === true) return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
    if (!this.tutorConnectionReady()) {
      return { ok: false, message: TUTOR_PROGRAM_DISCONNECTED_ERROR };
    }
    const identity = this.tutorIdentity();
    const token = (this.tutorAccessTokens.get(modelId) ?? 0) + 1;
    this.tutorAccessTokens.set(modelId, token);
    this.tutorAccessStates.set(modelId, {
      access: previous?.access ?? null,
      loading: false,
      busy: true,
      error: null,
      loadedIdentity: previous?.loadedIdentity,
    });
    try {
      const access = await setter.call(this.source, {
        modelId,
        enabled,
        ...(discoverWidgets === undefined ? {} : { discoverWidgets }),
      });
      if (this.disposed || this.tutorAccessTokens.get(modelId) !== token) {
        return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
      }
      if (this.tutorIdentity() !== identity) {
        return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
      }
      runInAction(() => {
        this.tutorAccessStates.set(modelId, {
          access,
          loading: false,
          busy: false,
          error: null,
          loadedIdentity: identity,
        });
      });
      return { ok: true };
    } catch (error) {
      if (this.disposed || this.tutorAccessTokens.get(modelId) !== token) {
        return { ok: false, message: TUTOR_ACCESS_UPDATE_FAILED_ERROR };
      }
      const message = this.tutorAccessFailureMessage(error, TUTOR_ACCESS_UPDATE_FAILED_ERROR);
      runInAction(() => {
        this.tutorAccessStates.set(modelId, {
          access: this.tutorAccessStates.get(modelId)?.access ?? null,
          loading: false,
          busy: false,
          error: message,
          loadedIdentity: undefined,
        });
      });
      return { ok: false, message };
    }
  }

  private tutorAccessFailureMessage(error: unknown, fallback: string): string {
    const envelope =
      error instanceof Error && 'envelope' in error
        ? (error as { envelope?: { code?: string; message?: string } }).envelope
        : null;
    const code = envelope?.code;
    if (code === 'permission_denied' || code === 'unauthorized' || code === 'forbidden') {
      return TUTOR_PROGRAM_DISCONNECTED_ERROR;
    }
    if (code === 'unavailable' && envelope?.message === 'Not connected to the daemon') {
      return TUTOR_PROGRAM_DISCONNECTED_ERROR;
    }
    return fallback;
  }

  async confirmTutorAssessment(sessionId: string, input: TutorAssessmentConfirm): Promise<boolean> {
    if (this.disposed) return false;
    const step = this.study.activeStepFor(sessionId);
    if (
      step === null ||
      step.id !== input.stepId ||
      step.revision !== input.revision ||
      this.study.stateFor(sessionId).pending !== null ||
      this.tutorConfirmBusy.has(sessionId)
    ) {
      this.tutorConfirmErrors.set(sessionId, {
        messageId: input.messageId,
        notice: TUTOR_ASSESSMENT_OUTDATED_NOTICE,
      });
      return false;
    }
    const message = this.entryFor(sessionId).messages.find((row) => row.id === input.messageId);
    const effect = message?.role === 'assistant' ? message.tutor : undefined;
    if (
      effect?.kind !== 'assessment' ||
      effect.stepId !== input.stepId ||
      effect.revision !== input.revision
    ) {
      this.tutorConfirmErrors.set(sessionId, {
        messageId: input.messageId,
        notice: TUTOR_ASSESSMENT_OUTDATED_NOTICE,
      });
      return false;
    }
    this.tutorConfirmBusy.set(sessionId, input.messageId);
    this.tutorConfirmErrors.delete(sessionId);
    try {
      const result = await this.study.confirm(sessionId, input.stepId, input.outcome);
      if (result === null) {
        const studyError = this.study.stateFor(sessionId).error;
        if (studyError !== null) {
          this.tutorConfirmErrors.set(sessionId, {
            messageId: input.messageId,
            notice: studyError,
          });
        }
        return false;
      }
      return result.step?.phase === 'completed';
    } finally {
      if (this.tutorConfirmBusy.get(sessionId) === input.messageId) {
        this.tutorConfirmBusy.delete(sessionId);
      }
    }
  }

  clearTutorConfirmError(sessionId: string): void {
    this.tutorConfirmErrors.delete(sessionId);
  }

  dismissTutorEffect(sessionId: string, messageId: string): void {
    const confirm = this.tutorConfirmErrors.get(sessionId);
    if (confirm?.messageId === messageId) this.tutorConfirmErrors.delete(sessionId);
    this.tutorPrograms.clearMessageFeedback(sessionId, messageId);
  }

  tutorConfirmErrorFor(sessionId: string): (StudyNotice & { readonly messageId: string }) | null {
    const entry = this.tutorConfirmErrors.get(sessionId);
    return entry ? { ...entry.notice, messageId: entry.messageId } : null;
  }

  tutorProgramNoticeFor(sessionId: string): (TutorNotice & { readonly messageId?: string }) | null {
    return this.tutorPrograms.noticeForSession(sessionId);
  }

  tutorErrorFor(sessionId: string): (StudyNotice & { readonly messageId?: string }) | null {
    return this.tutorConfirmErrorFor(sessionId) ?? this.tutorPrograms.errorForSession(sessionId);
  }

  tutorBusyMessageIdFor(sessionId: string): string | null {
    return this.tutorConfirmBusy.get(sessionId) ?? this.tutorPrograms.busyMessageIdFor(sessionId);
  }

  tutorWorkspaceDisabledReason(sessionId: string): string | null {
    if (this.disposed) return SHELL_BUSY_REASON;
    const active = this.study.activeStepFor(sessionId);
    if (active?.exercise !== undefined && isActiveExerciseStep(active)) {
      return EXERCISE_TUTOR_DISABLED_REASON;
    }
    if (this.isBusy(sessionId)) return SHELL_BUSY_REASON;
    if (this.study.stateFor(sessionId).pending !== null) return STUDY_PENDING_DISABLED_REASON;
    return this.tutorPrograms.disabledReasonFor(sessionId);
  }

  private activeTestMaskQuestionIds(sessionId: string): ReadonlySet<string> | null {
    const active = this.study.activeStepFor(sessionId);
    const activity = active?.exercise;
    if (active === null || activity === undefined || activity.kind !== 'test') return null;
    if (activity.stage !== 'answer' && activity.stage !== 'reasoning') return null;
    return new Set(activity.items.map((item) => item.questionId));
  }

  private maskExerciseHistory(
    sessionId: string,
    messages: readonly ShellMessage[],
  ): readonly ShellMessage[] {
    const questionIds = this.activeTestMaskQuestionIds(sessionId);
    if (questionIds === null) return messages;
    const activeId = this.study.activeStepFor(sessionId)?.id;
    let masked = false;
    const visible = messages.filter((message) => {
      if (message.role !== 'study' || message.step === undefined) return true;
      if (message.step.exercise === undefined || message.step.id === activeId) return true;
      if (!message.step.exercise.items.some((item) => questionIds.has(item.questionId))) {
        return true;
      }
      masked = true;
      return false;
    });
    return masked ? visible : messages;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- overlays latest steps, program and preview cards
  messagesFor(sessionId: string): readonly ShellMessage[] {
    const messages = this.entryFor(sessionId).messages;
    const active = this.study.activeStepFor(sessionId);
    const tracked = this.study.trackedStepIdsFor(sessionId);
    const program = this.tutorPrograms.programFor(sessionId);
    let hasStudyMessage = false;
    for (const message of messages) {
      if (message.role === 'study' && message.step !== undefined) {
        hasStudyMessage = true;
        break;
      }
    }
    if (!hasStudyMessage && active === null && tracked.length === 0 && program === null) {
      return messages;
    }
    let changed = false;
    const presentStepIds = new Set<string>();
    const overlay: ShellMessage[] = [];
    for (const message of messages) {
      if (message.role === 'study' && message.step !== undefined) {
        presentStepIds.add(message.step.id);
        const step = this.study.stepForMessage(sessionId, message.step as StudyStep);
        if (step !== message.step || step.title !== message.text) {
          changed = true;
          overlay.push({ ...message, text: step.title, step });
        } else {
          overlay.push(message);
        }
        continue;
      }
      if (message.role === 'assistant' && program !== null) {
        const programOverlay = this.tutorPrograms.overlayForMessage(sessionId, message.id);
        if (programOverlay !== null) {
          changed = true;
          overlay.push({ ...message, tutorProgram: programOverlay });
          continue;
        }
      }
      overlay.push(message);
    }
    const activeStep = active === null ? null : (this.study.latestStepById(active.id) ?? active);
    const activeSynthetic = activeStep !== null && !presentStepIds.has(activeStep.id);
    const detachedBeforePage =
      activeStep !== null &&
      activeSynthetic &&
      this.study.isDetachedActiveStep(sessionId, activeStep.id) &&
      this.entryFor(sessionId).hasOlder &&
      messages.length > 0;
    const syntheticIds: string[] = [];
    if (activeStep !== null && activeSynthetic && !detachedBeforePage) {
      syntheticIds.push(activeStep.id);
    }
    for (const id of tracked) {
      if (
        presentStepIds.has(id) ||
        syntheticIds.includes(id) ||
        (activeSynthetic && activeStep?.id === id)
      ) {
        continue;
      }
      syntheticIds.push(id);
    }
    if (syntheticIds.length > 0) {
      changed = true;
      for (const id of syntheticIds) {
        const step = this.study.latestStepById(id) ?? (activeStep?.id === id ? activeStep : null);
        if (step === null) continue;
        overlay.push({ id: step.id, role: 'study', text: step.title, step });
      }
    }
    if (detachedBeforePage && activeStep !== null) {
      return this.maskExerciseHistory(sessionId, [
        { id: activeStep.id, role: 'study', text: activeStep.title, step: activeStep },
        ...overlay,
      ]);
    }
    return this.maskExerciseHistory(sessionId, changed ? overlay : messages);
  }

  pendingMessageFor(sessionId: string): ShellMessage | null {
    return this.entryFor(sessionId).pendingMessage;
  }

  streamingMessageFor(sessionId: string): ShellMessage | null {
    return this.entryFor(sessionId).streamingMessage;
  }

  /** Reasoning disclosure state keyed by message id; default expanded while streaming. */
  isReasoningExpanded(messageId: string): boolean {
    const explicit = this.reasoningExpansion.get(messageId);
    if (explicit !== undefined) return explicit;
    return this.streamingMessageIds.has(messageId);
  }

  setReasoningExpanded(messageId: string, expanded: boolean): void {
    this.reasoningExpansion.set(messageId, expanded);
  }

  toggleReasoningExpanded(messageId: string): void {
    this.setReasoningExpanded(messageId, !this.isReasoningExpanded(messageId));
  }

  contextUsedTokensFor(sessionId: string): number | undefined {
    return (
      this.entryFor(sessionId).contextUsedTokens ?? this.saved.get(sessionId)?.contextUsedTokens
    );
  }

  isBusy(sessionId: string): boolean {
    if (this.entryFor(sessionId).busy) return true;
    return (
      this.saved.get(sessionId)?.busy ??
      this.sessions.some((session) => session.id === sessionId && session.busy === true)
    );
  }

  private activeExerciseInputStep(id: string): StudyStep | null {
    const step = this.study.activeStepFor(id);
    return step !== null && isActiveExerciseStep(step) ? step : null;
  }

  private async sendExerciseInput(id: string, step: StudyStep): Promise<void> {
    if (this.exercises.isBusy(id)) return;
    if (this.composerIntentFor(id) === 'answer') {
      await this.sendStudyAnswer(true);
      return;
    }
    const question = this.draftFor(id);
    if (question.trim().length === 0) return;
    this.exercises.showClarification(id, step, exerciseClarification(step));
    if (this.draftFor(id) === question) this.setDraft(id, '');
  }

  async send(): Promise<void> {
    if (this.disposed) return;
    const id = this.activeSessionId;
    if (id === null) {
      await this.submitHome();
      return;
    }
    const exerciseStep = this.activeExerciseInputStep(id);
    if (exerciseStep !== null) {
      await this.sendExerciseInput(id, exerciseStep);
      return;
    }
    const initial = this.draftFor(id);
    if (this.studySlashActionFor(initial) !== null) {
      await this.dispatchStudySlash(id, initial);
      return;
    }
    if (this.isBusy(id) || this.modelReason(id) !== null || initial.trim().length === 0) return;
    const wait = this.tutorAccessWaitFor(this.modelSelectionFor(id));
    if (wait !== null) await wait;
    if (this.disposed || this.isBusy(id) || this.modelReason(id) !== null) return;
    const content = this.draftFor(id);
    if (content.trim().length === 0) return;
    await this.dispatchSend(id, { text: content, attachments: this.attachmentsFor(id) }, 'consume');
  }

  async sendStudyAnswer(manual = false): Promise<void> {
    if (this.disposed) return;
    const id = this.activeSessionId;
    if (id === null || this.isBusy(id) || this.exercises.isBusy(id)) return;
    const exerciseStep = this.activeExerciseInputStep(id);
    if (exerciseStep !== null) {
      await this.exercises.submit(id, exerciseStep);
      return;
    }
    const submission = this.answerSubmissionFor(id);
    if (submission === null) return;
    const step = this.study.activeStepFor(id);
    const document = step === null ? undefined : learningDocumentOfStep(step);
    const fromDocument = document !== undefined;
    if (
      !fromDocument &&
      submission.selection === undefined &&
      this.studySlashActionFor(submission.answer) !== null
    ) {
      await this.dispatchStudySlash(id, submission.answer);
      return;
    }
    const specialistDocument =
      document !== undefined &&
      document.blocks.some((block) => learningBlockWidgetId(block) !== undefined);
    const submissionModelId = step?.tutorRequest?.modelId ?? this.modelSelectionFor(id).modelId;
    const review = this.prepareAnswerReview(id, submission, manual);
    const outcome = await this.study.answer(id, submission.stepId, submission.answer, {
      ...(review.reviewModelId === undefined ? {} : { reviewModelId: review.reviewModelId }),
      ...(submission.selection === undefined ? {} : { selection: submission.selection }),
      ...(submission.manualFallback === true ? { manualFallback: true } : {}),
    });
    if (outcome === null) {
      this.refreshTutorAccessAfterDocumentRefusal(id, specialistDocument, submissionModelId);
      return;
    }
    this.clearStaleFeedbackFailure(id);
    if (review.reviewSelection === null || review.reviewModelId === undefined) return;
    const saved = outcome.result.step;
    if (saved === undefined || saved.answer === undefined) return;
    if (!this.reviewAvailableForSavedStep(id, review.reviewModelId, saved)) return;
    await this.sendFeedbackResponse(id, saved, outcome.operationId, review.reviewSelection);
  }

  private prepareAnswerReview(
    id: string,
    submission: AnswerSubmission,
    manual: boolean,
  ): AnswerReviewTarget {
    const hasContent = submission.selection !== undefined || submission.answer.trim().length > 0;
    if (manual || !hasContent || submission.manualFallback === true) {
      return { reviewSelection: null, reviewModelId: undefined };
    }
    const requested = this.reviewModelIdFor(id);
    const reviewSelection = this.reviewSelectionFor(id, requested);
    if (reviewSelection === null) return { reviewSelection: null, reviewModelId: undefined };
    return { reviewSelection, reviewModelId: requested };
  }

  private refreshTutorAccessAfterDocumentRefusal(
    id: string,
    specialistDocument: boolean,
    modelId: string | undefined,
  ): void {
    if (!specialistDocument || modelId === undefined) return;
    const error = this.study.stateFor(id).error;
    if (
      error === null ||
      error.title === STUDY_ANSWER_UNCERTAIN_NOTICE.title ||
      error.title === STUDY_NOT_CONNECTED_NOTICE.title
    ) {
      return;
    }
    void this.ensureTutorAccess(modelId, true);
  }

  private reviewAvailableForSavedStep(id: string, modelId: string, saved: StudyStep): boolean {
    if (!this.tutorEnabledForSelection({ modelId })) return false;
    if (learningDocumentOfStep(saved) === undefined) return true;
    return this.learningDocumentSpecialistsSupported(id, saved);
  }

  private reviewSelectionFor(id: string, reviewModelId: string | undefined): ModelSelection | null {
    if (reviewModelId === undefined) return null;
    const sessionSelection = this.modelSelectionFor(id);
    return this.effectiveSelection({
      modelId: reviewModelId,
      ...(sessionSelection.modelId === reviewModelId &&
      sessionSelection.reasoningLevel !== undefined
        ? { reasoningLevel: sessionSelection.reasoningLevel }
        : {}),
    });
  }

  private documentAnswerSubmissionFor(
    id: string,
    step: StudyStep,
    intent: ComposerAnswerIntent,
    answer: string,
  ): AnswerSubmission | null {
    const response = learningResponseBlockOfStep(step);
    if (response === undefined) return null;
    const specialistsSupported = this.learningDocumentSpecialistsSupported(id, step);
    if (isLearningSelectionBlock(response)) {
      if (intent.structured === true && specialistsSupported) {
        const selection = this.study.learningSelectionFor(id, step);
        if (learningSelectionAnswer(step, selection) === undefined) return null;
        return { stepId: step.id, answer: '', selection };
      }
      if (intent.required && answer.trim().length === 0) return null;
      return { stepId: step.id, answer, manualFallback: true };
    }
    if (intent.required && answer.trim().length === 0) return null;
    return {
      stepId: step.id,
      answer,
      ...(specialistsSupported ? {} : { manualFallback: true }),
    };
  }

  private answerSubmissionFor(id: string): AnswerSubmission | null {
    const step = this.study.activeStepFor(id);
    if (step === null) return null;
    const intent = this.answerIntentFor(id);
    if (intent === null || !intent.canSubmit) return null;
    const answer = this.study.answerDraftFor(id, step.id);
    if (learningDocumentOfStep(step) !== undefined) {
      return this.documentAnswerSubmissionFor(id, step, intent, answer);
    }
    if (intent.required && answer.trim().length === 0) return null;
    return { stepId: step.id, answer };
  }

  private clearStaleFeedbackFailure(id: string): void {
    const failed = this.entryFor(id).failedSubmission;
    if (failed?.turn?.tutor?.intent !== 'response') return;
    runInAction(() => {
      this.patchSession(id, {
        sendError: null,
        failedSubmission: null,
        restoredFailure: false,
      });
    });
  }

  private async sendFeedbackResponse(
    id: string,
    saved: StudyStep,
    operationId: string,
    selection: ModelSelection,
  ): Promise<void> {
    const turn = this.buildResponseTurn(id, saved.id, saved.revision, operationId);
    if (turn === undefined) return;
    const payload: SubmissionPayload = {
      text: TUTOR_RESPONSE_TEXT,
      attachments: EMPTY_ATTACHMENTS,
      selection,
      turn,
    };
    if (this.isBusy(id)) {
      runInAction(() => {
        this.patchSession(id, {
          sendError: SHELL_BUSY_REASON,
          failedSubmission: {
            text: TUTOR_RESPONSE_TEXT,
            attachments: EMPTY_ATTACHMENTS,
            selection,
            turn,
          },
          restoredFailure: false,
        });
      });
      return;
    }
    await this.dispatchSend(id, payload, 'response');
  }

  setStudyLearning(learning: StudyLearningBackend | null): void {
    if (this.disposed) return;
    this.learningSource = learning;
  }

  syncStudyConnection(identity: string | undefined, connected: boolean): void {
    if (this.disposed) return;
    if (!connected && identity === undefined) {
      if (this.studyConnectedSeen) {
        this.clearForExplicitDisconnect();
      } else {
        this.study.setConnected(false);
        this.exercises.noteConnectionLost();
        this.resetTutorConnection();
      }
      return;
    }
    if (connected) this.studyConnectedSeen = true;
    const next = identity ?? this.historyIdentity ?? this.source.historyIdentity;
    if (next !== undefined) {
      this.study.setConnectionIdentity(next);
      this.tutorPrograms.setConnectionIdentity(next);
    }
    this.study.setConnected(connected);
    if (!connected) this.exercises.noteConnectionLost();
    this.syncTutorConnection(connected);
  }

  private resetTutorConnection(): void {
    this.tutorPrograms.setConnectionIdentity(undefined);
    this.tutorPrograms.setConnected(false);
    this.tutorAccessStates.clear();
    this.tutorConnectedState = false;
  }

  private syncTutorConnection(connected: boolean): void {
    const nowConnected =
      connected && (this.source.tutorConnected ?? this.tutorAccessSourceAvailable());
    const wasConnected = this.tutorConnectedState;
    if (wasConnected && !nowConnected) this.tutorPrograms.noteConnectionLost();
    this.tutorConnectedState = nowConnected;
    if (!nowConnected) return;
    this.tutorPrograms.setConnected(true);
    if (wasConnected) return;
    const activeModel = this.activeModelSelection.modelId;
    if (activeModel !== undefined) void this.ensureTutorAccess(activeModel, true);
    for (const modelId of Array.from(this.tutorAccessStates.keys())) {
      if (modelId !== activeModel) void this.ensureTutorAccess(modelId, true);
    }
  }

  async startStudy(
    action: StudyStartAction,
    options: { readonly sessionId?: string | null; readonly conceptId?: string } = {},
  ): Promise<StudyResult | null> {
    if (this.disposed) return null;
    const sessionId = options.sessionId ?? null;
    if (sessionId === null) {
      const outcome = await this.startStudyFromHome(action, options.conceptId);
      if (outcome.step !== null) return { step: outcome.step };
      if (outcome.empty !== null) return { empty: outcome.empty };
      return null;
    }
    const selection = this.studySelectionForSession(sessionId);
    const result = await this.study.start(sessionId, action, {
      ...(options.conceptId !== undefined ? { conceptId: options.conceptId } : {}),
      ...(selection.modelId !== undefined ? { modelId: selection.modelId } : {}),
      ...(selection.reasoningLevel !== undefined
        ? { reasoningLevel: selection.reasoningLevel }
        : {}),
    });
    if (result !== null && result.session !== undefined) {
      runInAction(() => this.adoptStudySummary(result.session!));
    }
    if (
      result !== null &&
      result.step !== undefined &&
      this.activeSessionId === sessionId &&
      this.workspaceMounted &&
      this.isSavedSession(sessionId) &&
      !this.transcripts.has(sessionId)
    ) {
      void this.loadSession(sessionId);
    }
    return result;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- home start, draft handoff and routing
  async startStudyFromHome(
    action: StudyStartAction,
    conceptId?: string,
  ): Promise<StudyHomeOutcome> {
    if (this.disposed || this.studyHomeBusy) {
      return {
        ok: false,
        sessionId: null,
        step: null,
        empty: null,
        error: this.study.globalError,
      };
    }
    this.studyHomeBusy = true;
    this.study.setGlobalError(null);
    const homeDraftBefore = this.homeDraft;
    const homeAttachmentsBefore = this.homeAttachments;
    const activeStep = this.study.globalActiveStep;
    const activeSession = this.study.globalActiveSession;
    const resumeExisting = action === 'learn' && activeStep !== null && activeSession !== null;
    const targetSessionId =
      resumeExisting && activeSession !== null ? activeSession.id : chatId('session');
    let selection: ModelSelection;
    if (resumeExisting && activeSession !== null) selection = savedSelection(activeSession);
    else selection = this.homeStudySelection();
    let result: StudyResult | null = null;
    try {
      result = await this.study.start(targetSessionId, action, {
        ...(conceptId !== undefined ? { conceptId } : {}),
        ...(selection.modelId !== undefined ? { modelId: selection.modelId } : {}),
        ...(selection.reasoningLevel !== undefined
          ? { reasoningLevel: selection.reasoningLevel }
          : {}),
      });
    } finally {
      this.studyHomeBusy = false;
    }
    if (this.disposed) {
      return { ok: false, sessionId: null, step: null, empty: null, error: null };
    }
    if (result === null) {
      const error = this.study.stateFor(targetSessionId).error ?? this.study.globalError;
      if (error !== null) this.study.setGlobalError(error);
      this.study.clearSession(targetSessionId);
      return { ok: false, sessionId: null, step: null, empty: null, error };
    }
    if (result.empty !== undefined && result.step === undefined) {
      this.study.recordGlobalEmpty(result.empty);
      this.study.setGlobalError(null);
      this.study.clearSession(targetSessionId);
      return { ok: true, sessionId: null, step: null, empty: result.empty, error: null };
    }
    this.study.recordGlobalEmpty(null);
    this.study.setGlobalError(null);
    if (result.session !== undefined) {
      runInAction(() => this.adoptStudySummary(result.session!));
    }
    runInAction(() => {
      const known =
        this.isSavedSession(targetSessionId) ||
        this.sessions.some((row) => row.id === targetSessionId);
      if (!known) {
        this.localSessionIds.add(targetSessionId);
        this.sessions = [
          {
            id: targetSessionId,
            title: result?.step?.title ?? NEW_SESSION_TITLE,
            busy: false,
          },
          ...this.sessions,
        ];
      }
      const entry = this.sessionData.get(targetSessionId);
      if (entry === undefined && !this.isSavedSession(targetSessionId)) {
        this.patchSession(targetSessionId, { status: 'ready', busy: false });
      }
      if (!resumeExisting) {
        if (homeAttachmentsBefore.length > 0 && this.attachmentsFor(targetSessionId).length === 0) {
          this.setAttachmentsValue(targetSessionId, homeAttachmentsBefore);
          this.homeAttachments = EMPTY_ATTACHMENTS;
        }
        const draftSlash = this.studySlashActionFor(homeDraftBefore);
        if (
          draftSlash === null &&
          homeDraftBefore.trim().length > 0 &&
          this.draftFor(targetSessionId).length === 0
        ) {
          this.setDraft(targetSessionId, homeDraftBefore);
          if (this.homeDraft === homeDraftBefore) this.homeDraft = '';
        } else if (
          draftSlash !== null &&
          draftSlash === action &&
          this.homeDraft === homeDraftBefore
        ) {
          this.homeDraft = '';
        }
        this.homeSelection = EMPTY_SELECTION;
      }
      this.activateSession(targetSessionId);
    });
    if (
      this.isSavedSession(targetSessionId) &&
      this.workspaceMounted &&
      !this.transcripts.has(targetSessionId)
    ) {
      void this.loadSession(targetSessionId);
    }
    return {
      ok: true,
      sessionId: targetSessionId,
      step: result.step ?? null,
      empty: null,
      error: null,
    };
  }

  async choosePlacementConcept(conceptId: string): Promise<StudyHomeOutcome> {
    if (this.disposed) {
      return { ok: false, sessionId: null, step: null, empty: null, error: null };
    }
    const sessionId = this.study.placementSessionId;
    this.study.setPlacementBusy(conceptId);
    try {
      if (sessionId === null) {
        const outcome = await this.startStudyFromHome('placement', conceptId);
        if (outcome.ok) {
          this.study.closePlacement();
        } else {
          this.study.setPlacementError(outcome.error);
        }
        return outcome;
      }
      const result = await this.startStudy('placement', { sessionId, conceptId });
      if (result !== null) {
        this.study.closePlacement();
        return {
          ok: true,
          sessionId,
          step: result.step ?? null,
          empty: result.empty ?? null,
          error: null,
        };
      }
      const error = this.study.stateFor(sessionId).error;
      this.study.setPlacementError(error);
      return { ok: false, sessionId: null, step: null, empty: null, error };
    } finally {
      if (this.study.placementSessionId !== null) this.study.setPlacementBusy(null);
    }
  }

  openPlacement(sessionId: string | null): void {
    if (this.disposed) return;
    if (sessionId === null) this.leaveActiveSession();
    this.study.openPlacement(sessionId);
  }

  async continueStudyAfter(sessionId: string): Promise<StudyResult | null> {
    if (this.disposed) return null;
    const state = this.study.stateFor(sessionId);
    if (state.pending !== null || state.confirmUncertain) return null;
    if (this.study.refreshing || this.study.refreshError !== null) return null;
    return this.startStudy('next', { sessionId });
  }

  finishStudy(sessionId: string | null): void {
    if (this.disposed) return;
    if (sessionId !== null) {
      this.composerIntents.delete(sessionId);
    }
    this.leaveActiveSession();
  }

  leaveActiveSession(): void {
    const previous = this.activeSessionId;
    if (previous === null) return;
    this.activeSessionId = null;
    this.releaseInactiveTranscript(previous);
  }

  async handleLegacyStudyEntry(entry: string | undefined): Promise<StudyHomeOutcome> {
    if (this.disposed) {
      return { ok: false, sessionId: null, step: null, empty: null, error: null };
    }
    if (entry !== 'learn' && entry !== 'next' && entry !== 'review' && entry !== 'placement') {
      return { ok: true, sessionId: null, step: null, empty: null, error: null };
    }
    this.leaveActiveSession();
    if (entry === 'placement') {
      this.study.openPlacement(null);
      return { ok: true, sessionId: null, step: null, empty: null, error: null };
    }
    return this.startStudyFromHome(entry);
  }

  async retry(sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const id = sessionId ?? this.activeSessionId;
    if (id === null) {
      await this.submitHome();
      return;
    }
    const entry = this.entryFor(id);
    const retained = entry.failedSubmission;
    const selection = retained?.selection ?? this.modelSelectionFor(id);
    if (this.isBusy(id) || this.modelReasonForSelection(selection) !== null) return;
    if (retained !== null) {
      if (retained.text.trim().length === 0) return;
      await this.dispatchSend(id, retained, 'retained');
      return;
    }
    const content = this.draftFor(id);
    if (content.trim().length === 0) return;
    const failed = this.failedTurns.get(id);
    const unchanged =
      failed &&
      failed.revision === this.draftRevision(id) &&
      failed.selection.modelId === selection.modelId &&
      failed.selection.reasoningLevel === this.effectiveSelection(selection)?.reasoningLevel;
    await this.dispatchSend(
      id,
      {
        text: content,
        attachments: this.attachmentsFor(id),
        turn: unchanged ? failed.turn : undefined,
      },
      'consume',
    );
  }

  retryTargetFor(sessionId: string): RetryTarget | null {
    const entry = this.entryFor(sessionId);
    if (entry.sendError === null) return null;
    if (entry.failedSubmission !== null) return 'previous';
    return entry.restoredFailure ? 'draft' : null;
  }

  retryDisabledReasonFor(sessionId: string): string | null {
    if (this.retryTargetFor(sessionId) === null) return null;
    if (this.isBusy(sessionId)) return SHELL_BUSY_REASON;
    const entry = this.entryFor(sessionId);
    const selection = entry.failedSubmission?.selection ?? this.modelSelectionFor(sessionId);
    const modelReason = this.modelReasonForSelection(selection);
    if (modelReason !== null) return modelReason;
    if (entry.failedSubmission !== null) {
      return entry.failedSubmission.text.trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
    }
    return this.draftFor(sessionId).trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
  }

  stop(sessionId?: string): void {
    const id = sessionId ?? this.activeSessionId;
    if (id === null) return;
    const controller = this.sendControllers.get(id);
    if (!controller) return;
    const pending = this.pendingSends.get(id);
    if (pending?.turn) {
      if (controller.signal.aborted) return;
      this.finishTurnStream(pending.stream, true);
      this.patchSession(id, { stopping: true });
      controller.abort('stop');
      return;
    }
    this.sendControllers.delete(id);
    this.pendingSends.delete(id);
    const stoppedMessages = pending === undefined ? null : this.stopPendingTurn(id, pending);
    runInAction(() => {
      if (pending?.retryingRetained) {
        if (stoppedMessages !== null) {
          this.patchSession(id, {
            busy: false,
            pendingMessage: null,
            streamingMessage: null,
            messages: stoppedMessages,
            sendError: null,
            failedSubmission: null,
            restoredFailure: false,
          });
        } else {
          const entry = this.entryFor(id);
          this.patchSession(id, {
            busy: false,
            pendingMessage: null,
            streamingMessage: null,
            sendError: SHELL_SEND_ERROR,
            failedSubmission: entry.failedSubmission ?? {
              text: pending.text,
              attachments: pending.attachments,
              selection: pending.selection,
            },
            restoredFailure: false,
          });
        }
      } else {
        this.patchSession(id, {
          busy: false,
          pendingMessage: null,
          streamingMessage: null,
          ...(stoppedMessages !== null ? { messages: stoppedMessages } : {}),
        });
      }
    });
    controller.abort('stop');
    if (pending !== undefined) this.releaseUnowned(pending.attachments);
  }

  modelSelectionFor(sessionId: string): ModelSelection {
    return this.modelSelections.get(sessionId) ?? this.defaultModelSelection;
  }

  usableModelFor(sessionId: string): ModelOption | null {
    return this.usableModelForSelection(this.modelSelectionFor(sessionId));
  }

  updateModelCatalog(options: readonly ModelOption[]): void {
    this.modelCatalog = options;
    const modelId = this.activeModelSelection.modelId;
    if (modelId !== undefined) void this.ensureTutorAccess(modelId);
  }

  /** Adopts a fixture/story catalog; the shared LLM model no longer overwrites it. */
  useExternalModelCatalog(options: readonly ModelOption[]): void {
    this.modelCatalogFromLlm = false;
    this.updateModelCatalog(options);
  }

  async selectModel(sessionId: string, selection: ModelSelection): Promise<void> {
    const next = this.normalizedSelection(selection);
    if (next.modelId === undefined) this.modelSelections.delete(sessionId);
    else this.modelSelections.set(sessionId, next);
    if (next.modelId !== undefined) void this.ensureTutorAccess(next.modelId);
    if (!this.isSavedSession(sessionId) || !this.source.updateSession || !next.modelId) return;
    this.selecting.set(sessionId, next);
    this.patchSession(sessionId, { actionError: null });
    try {
      const summary = await this.source.updateSession({
        sessionId,
        modelId: next.modelId,
        reasoningLevel: next.reasoningLevel,
      });
      if (this.selecting.get(sessionId) !== next) return;
      this.selecting.delete(sessionId);
      runInAction(() => this.upsertSaved(summary));
    } catch {
      if (this.selecting.get(sessionId) !== next) return;
      this.selecting.delete(sessionId);
      runInAction(() => {
        const saved = this.saved.get(sessionId);
        if (saved) this.modelSelections.set(sessionId, savedSelection(saved));
        this.patchSession(sessionId, { actionError: SELECTION_ERROR });
      });
    }
  }

  selectHomeModel(selection: ModelSelection): void {
    this.homeSelection = this.normalizedSelection(selection);
    this.homeCommandError = null;
    const modelId = this.homeSelection.modelId;
    if (modelId !== undefined) void this.ensureTutorAccess(modelId);
  }

  registerDestination(destination: ShellDestination): void {
    this.registry = registerRegistryDestination(this.registry, destination);
  }

  selectDestination(id: string): void {
    this.registry = selectRegistryDestination(this.registry, id);
  }

  removeDestination(id: string): void {
    this.registry = removeRegistryDestination(this.registry, id);
  }

  requestContext(): void {
    this.registry = requestRegistryContext(this.registry);
  }

  closeContext(): void {
    this.registry = closeRegistryContext(this.registry);
  }

  requestModelSelection(): void {
    this.modelMenuRequest += 1;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tutorPrograms.dispose();
    this.listWatch?.close();
    this.listWatch = undefined;
    this.sessionsStatus = 'idle';
    this.loadingOlderSessions = false;
    for (const watch of this.transcripts.values()) watch.close();
    this.transcripts.clear();
    this.selecting.clear();
    this.failedTurns.clear();
    this.localReasoning.clear();
    const owned = this.ownedAttachments();
    for (const pending of this.pendingSends.values()) {
      this.finishTurnStream(pending.stream, true);
    }
    for (const [id, controller] of this.sendControllers) {
      this.patchSession(id, { busy: false, streamingMessage: null });
      controller.abort();
    }
    this.sendControllers.clear();
    this.pendingSends.clear();
    this.acceptedAttachments.clear();
    this.sessionAttachments.clear();
    this.reasoningExpansion.clear();
    this.streamingMessageIds.clear();
    this.homeAttachments = EMPTY_ATTACHMENTS;
    for (const [id, entry] of this.sessionData) {
      const dropHistory = this.persistent && !this.localSessionIds.has(id);
      this.patchSession(id, {
        status: dropHistory || entry.status === 'loading' ? 'idle' : entry.status,
        ...(dropHistory ? { messages: EMPTY_MESSAGES, hasOlder: false, olderError: null } : {}),
        loadingOlder: false,
        stopping: false,
        busy: false,
        pendingMessage: null,
        streamingMessage: null,
        sendError: null,
        failedSubmission: null,
        restoredFailure: false,
      });
    }
    this.study.dispose();
    this.exercises.dispose();
    this.learningSource = null;
    try {
      this.source.dispose?.();
    } catch {
      // Source teardown must not block attachment release.
    }
    const released = new Set<string>();
    for (const attachment of owned) {
      if (released.has(attachment.uri)) continue;
      released.add(attachment.uri);
      releaseAttachmentUri(attachment.uri);
    }
  }

  private entryFor(id: string): SessionEntry {
    return this.sessionData.get(id) ?? EMPTY_ENTRY;
  }

  private patchSession(id: string, patch: Partial<SessionEntry>): void {
    this.sessionData.set(id, { ...this.entryFor(id), ...patch });
  }

  private setDraftValue(sessionId: string, text: string): void {
    if (text.length === 0) this.drafts.delete(sessionId);
    else this.drafts.set(sessionId, text);
  }

  private setAttachmentsValue(sessionId: string, items: readonly ComposerAttachment[]): void {
    if (items.length === 0) this.sessionAttachments.delete(sessionId);
    else this.sessionAttachments.set(sessionId, [...items]);
  }

  private bumpDraftRevision(sessionId: string): number {
    const next = (this.draftRevisions.get(sessionId) ?? 0) + 1;
    this.draftRevisions.set(sessionId, next);
    return next;
  }

  private draftRevision(sessionId: string): number {
    return this.draftRevisions.get(sessionId) ?? 0;
  }

  private isCurrentSend(id: string, controller: AbortController): boolean {
    return (
      !this.disposed && !controller.signal.aborted && this.sendControllers.get(id) === controller
    );
  }

  private rememberReasoning(id: string, pending: PendingSend): void {
    if (!pending.turn || !pending.stream.reasoning) return;
    const reasoning = this.localReasoning.get(id) ?? new Map<string, string>();
    reasoning.set(pending.turn.assistantMessageId, pending.stream.reasoning);
    this.localReasoning.set(id, reasoning);
  }

  private reconcileFailedTurn(id: string, messages: readonly ShellMessage[]): void {
    const entry = this.entryFor(id);
    const failed = this.failedTurns.get(id);
    const turn = failed?.turn ?? entry.failedSubmission?.turn;
    if (!turn || !messages.some((message) => message.id === turn.assistantMessageId)) return;
    if (failed?.revision === this.draftRevision(id)) {
      const attachments = this.attachmentsFor(id);
      this.setDraftValue(id, '');
      this.setAttachmentsValue(id, EMPTY_ATTACHMENTS);
      this.releaseUnowned(attachments);
    }
    this.clearFailureState(id);
  }

  private recordSendFailure(id: string, pending: PendingSend, error: unknown): void {
    const reason = workspaceSendReason(error, SHELL_SEND_ERROR);
    this.finishTurnStream(pending.stream, true);
    if (pending.turn?.tutor?.intent === 'response') {
      runInAction(() => {
        this.patchSession(id, {
          pendingMessage: null,
          streamingMessage: null,
          sendError: reason,
          failedSubmission: {
            text: pending.text,
            attachments: pending.attachments,
            selection: pending.selection,
            turn: pending.turn,
          },
          restoredFailure: false,
        });
      });
      return;
    }
    if (pending.silent) {
      runInAction(() => {
        this.patchSession(id, {
          pendingMessage: null,
          streamingMessage: null,
          sendError: reason,
        });
      });
      return;
    }
    runInAction(() => {
      if (pending.retryingRetained) {
        this.patchSession(id, {
          pendingMessage: null,
          streamingMessage: null,
          sendError: reason,
          failedSubmission: {
            text: pending.text,
            attachments: pending.attachments,
            selection: pending.selection,
            turn: pending.turn,
          },
          restoredFailure: false,
        });
        return;
      }
      if (this.draftRevision(id) === pending.revision) {
        this.setDraftValue(id, pending.text);
        this.setAttachmentsValue(id, pending.attachments);
        const revision = this.bumpDraftRevision(id);
        if (pending.turn)
          this.failedTurns.set(id, { turn: pending.turn, revision, selection: pending.selection });
        this.patchSession(id, {
          pendingMessage: null,
          streamingMessage: null,
          sendError: reason,
          failedSubmission: null,
          restoredFailure: true,
        });
        return;
      }
      this.patchSession(id, {
        pendingMessage: null,
        streamingMessage: null,
        sendError: reason,
        failedSubmission: {
          text: pending.text,
          attachments: pending.attachments,
          selection: pending.selection,
          turn: pending.turn,
        },
        restoredFailure: false,
      });
    });
  }

  private clearFailureState(id: string): void {
    this.failedTurns.delete(id);
    const failed = this.entryFor(id).failedSubmission;
    this.patchSession(id, {
      sendError: null,
      failedSubmission: null,
      restoredFailure: false,
    });
    if (failed !== null) this.releaseUnowned(failed.attachments);
  }

  private attachmentOwned(id: string): boolean {
    if ([...this.acceptedAttachments.values()].some((accepted) => accepted.has(id))) return true;
    const has = (items: readonly ComposerAttachment[] | undefined): boolean =>
      items?.some((item) => item.id === id) === true;
    if (has(this.homeAttachments)) return true;
    for (const items of this.sessionAttachments.values()) {
      if (has(items)) return true;
    }
    for (const pending of this.pendingSends.values()) {
      if (has(pending.attachments)) return true;
    }
    for (const entry of this.sessionData.values()) {
      if (entry.failedSubmission !== null && has(entry.failedSubmission.attachments)) return true;
      if (entry.messages.some((message) => has(message.attachments))) return true;
    }
    return false;
  }

  private releaseUnowned(items: readonly ComposerAttachment[]): void {
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (!this.attachmentOwned(item.id)) releaseAttachmentUri(item.uri);
    }
  }

  private ownedAttachments(): readonly ComposerAttachment[] {
    const owned = [...this.homeAttachments];
    for (const accepted of this.acceptedAttachments.values()) owned.push(...accepted.values());
    for (const items of this.sessionAttachments.values()) owned.push(...items);
    for (const pending of this.pendingSends.values()) owned.push(...pending.attachments);
    for (const entry of this.sessionData.values()) {
      if (entry.failedSubmission !== null) owned.push(...entry.failedSubmission.attachments);
      for (const message of entry.messages) {
        if (message.attachments) owned.push(...message.attachments);
      }
    }
    return owned;
  }

  private nextLocalSessionId(): string {
    if (this.persistent) {
      const id = chatId('session');
      this.localSessionIds.add(id);
      return id;
    }
    let id: string;
    do {
      this.localSessionCounter += 1;
      id = `local-session-${this.localSessionCounter}`;
    } while (this.sessions.some((session) => session.id === id));
    this.localSessionIds.add(id);
    return id;
  }

  private upsertSummary(id: string, title: string): void {
    const exists = this.sessions.some((item) => item.id === id);
    this.sessions = exists
      ? this.sessions.map((item) => (item.id === id ? { ...item, title } : item))
      : [{ id, title, busy: false }, ...this.sessions];
  }

  private modelReason(sessionId: string): string | null {
    return this.modelReasonForSelection(this.modelSelectionFor(sessionId));
  }

  private modelReasonForSelection(selection: ModelSelection): string | null {
    if (this.modelCatalog.length === 0)
      return selection.modelId ? SHELL_MODEL_NOT_CONFIGURED_REASON : SHELL_NO_MODEL_REASON;
    if (selection.modelId === undefined) return SHELL_NO_USABLE_MODEL_REASON;
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    if (!option) return SHELL_MODEL_NOT_CONFIGURED_REASON;
    if (option.status === 'ready') return null;
    return safeModelReason(option.unavailableReason, SHELL_MODEL_UNAVAILABLE_REASON);
  }

  private usableModelForSelection(selection: ModelSelection): ModelOption | null {
    if (selection.modelId === undefined) return null;
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    return option?.status === 'ready' ? option : null;
  }

  private normalizedSelection(selection: ModelSelection): ModelSelection {
    if (selection.modelId === undefined) return EMPTY_SELECTION;
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    const level =
      selection.reasoningLevel !== undefined &&
      option?.reasoningLevels?.includes(selection.reasoningLevel) === true
        ? selection.reasoningLevel
        : undefined;
    return level === undefined
      ? { modelId: selection.modelId }
      : { modelId: selection.modelId, reasoningLevel: level };
  }

  private async submitHomeStudySlash(studyAction: StudyStartAction): Promise<void> {
    const draft = this.homeDraft;
    this.homeSubmitting = true;
    this.homeCommandError = null;
    try {
      if (studyAction === 'placement') {
        this.leaveActiveSession();
        this.study.setGlobalError(null);
        this.study.openPlacement(null);
      } else {
        const outcome = await this.startStudyFromHome(studyAction);
        if (!outcome.ok) {
          this.homeCommandError = outcome.error?.message ?? null;
          return;
        }
        this.homeCommandError = null;
      }
      if (this.homeDraft === draft) this.homeDraft = '';
    } finally {
      this.homeSubmitting = false;
    }
  }

  private homeStudySelection(): ModelSelection {
    const raw =
      this.homeSelection.modelId === undefined ? this.defaultModelSelection : this.homeSelection;
    return this.normalizedSelection(raw);
  }

  private async submitHome(): Promise<void> {
    if (this.homeSubmitting || this.disposed) return;
    if (this.homeDraft.trim().length === 0) return;
    const studyAction = this.studySlashActionFor(this.homeDraft);
    if (studyAction !== null) {
      await this.submitHomeStudySlash(studyAction);
      return;
    }
    const parsed = parseSlashCommand(this.homeDraft);
    if (parsed !== null && parsed.command.name === 'program') {
      const command = parseProgramCommandArgs(parsed.args);
      if (!command.ok) {
        this.homeCommandError = command.message;
        return;
      }
      if (command.command.kind === 'generate' && command.command.instruction === undefined) {
        this.homeCommandError = PROGRAM_GOAL_REQUIRED_REASON;
        return;
      }
    }
    if (this.modelReasonForSelection(this.activeModelSelection) !== null) return;
    this.homeCommandError = null;
    this.homeSubmitting = true;
    try {
      const wait = this.tutorAccessWaitFor(this.activeModelSelection);
      if (wait !== null) await wait;
      if (this.disposed || this.homeDraft.trim().length === 0) return;
      if (this.modelReasonForSelection(this.activeModelSelection) !== null) return;
      const content = this.homeDraft;
      const selection = this.normalizedSelection(this.activeModelSelection);
      const attachments = this.homeAttachments;
      const id = this.newSession();
      this.setDraft(id, content);
      this.selectModel(id, selection);
      this.setAttachments(id, attachments);
      this.homeDraft = '';
      this.homeSelection = EMPTY_SELECTION;
      this.homeAttachments = EMPTY_ATTACHMENTS;
      await this.dispatchSend(id, { text: content, attachments }, 'consume');
    } finally {
      this.homeSubmitting = false;
    }
  }

  private startPendingSend(
    id: string,
    payload: SubmissionPayload,
    mode: SendMode,
    selection: ModelSelection,
  ): PendingSend {
    let revision = this.draftRevision(id);
    let previousAttachments: readonly ComposerAttachment[] = EMPTY_ATTACHMENTS;
    if (mode === 'consume') {
      this.clearFailureState(id);
      previousAttachments = this.attachmentsFor(id);
      this.setDraftValue(id, '');
      this.setAttachmentsValue(id, EMPTY_ATTACHMENTS);
      revision = this.bumpDraftRevision(id);
    } else if (mode === 'response') {
      this.clearFailureState(id);
    } else if (mode === 'retained') {
      this.patchSession(id, { sendError: null, restoredFailure: false });
    }
    const controller = new AbortController();
    const attachments = [...payload.attachments];
    const turn = payload.turn ?? this.buildSendTurn(id, selection);
    const learnerMessage: ShellMessage = {
      id: turn?.learnerMessageId ?? this.nextMessageId(this.entryFor(id).messages),
      role: 'learner',
      text: payload.text,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    const pending: PendingSend = {
      text: payload.text,
      attachments,
      selection,
      controller,
      revision,
      retryingRetained: mode === 'retained',
      silent: mode === 'silent',
      learnerMessage,
      turn,
      stream: createStreamingTurn(),
      committed: false,
    };
    this.sendControllers.set(id, controller);
    this.pendingSends.set(id, pending);
    if (mode === 'consume') this.releaseUnowned(previousAttachments);
    this.patchSession(id, {
      busy: true,
      pendingMessage: learnerMessage,
      streamingMessage: null,
      sendError: null,
      ...(mode === 'consume' ? { failedSubmission: null, restoredFailure: false } : {}),
    });
    return pending;
  }

  private finishPendingSend(id: string, pending: PendingSend, succeeded: boolean): void {
    if (this.disposed || this.sendControllers.get(id) !== pending.controller) return;
    this.sendControllers.delete(id);
    this.pendingSends.delete(id);
    if (succeeded && pending.attachments.length > 0) {
      // Accepted attachments belong to that session's transcript until it is replaced.
      // Record ownership before notifying observers so a reaction cannot dispose them unowned.
      const accepted = new Map(this.acceptedAttachments.get(id) ?? []);
      for (const attachment of pending.attachments) {
        accepted.set(attachment.id, attachment);
      }
      this.acceptedAttachments.set(id, accepted);
    }
    runInAction(() => {
      this.patchSession(id, { busy: false, stopping: false });
    });
  }

  private nextMessageId(existing: readonly ShellMessage[]): string {
    let id: string;
    do {
      this.localMessageCounter += 1;
      id = `local-message-${this.localMessageCounter}`;
    } while (existing.some((message) => message.id === id));
    return id;
  }

  private buildSendTurn(id: string, selection: ModelSelection): WorkspaceSendTurn | undefined {
    if (!this.persistent) return undefined;
    const tutor = this.conversationTurnFor(id, selection);
    return {
      create: this.localSessionIds.has(id),
      learnerMessageId: chatId('message'),
      assistantMessageId: chatId('message'),
      goal: this.saved.get(id)?.goal,
      ...(tutor !== undefined ? { tutor } : {}),
    };
  }

  private conversationTurnFor(
    id: string,
    selection: ModelSelection,
  ): WorkspaceTutorTurn | undefined {
    if (!this.tutorEnabledForSelection(selection)) return undefined;
    const step = this.study.activeStepFor(id);
    if (
      step !== null &&
      step.readOnly !== true &&
      step.phase !== 'completed' &&
      step.phase !== 'skipped'
    ) {
      return { intent: 'conversation', stepId: step.id, revision: step.revision };
    }
    const widgets = this.availableLearningWidgetsFor(selection.modelId);
    return {
      intent: 'conversation',
      ...(widgets.length > 0 ? { widgets: [...widgets] } : {}),
    };
  }

  private buildResponseTurn(
    id: string,
    stepId: string,
    revision: number,
    operationId: string,
  ): WorkspaceSendTurn | undefined {
    if (!this.persistent) return undefined;
    return {
      // A saved answer operation always belongs to an existing daemon chat session.
      create: false,
      learnerMessageId: chatId('message'),
      assistantMessageId: chatId('message'),
      goal: this.saved.get(id)?.goal,
      tutor: { intent: 'response', stepId, revision, operationId },
    };
  }

  private effectiveSelection(requested: ModelSelection): ModelSelection | null {
    const model = this.usableModelForSelection(requested);
    if (!model) return null;
    const level = requested.reasoningLevel;
    const reasoningLevel =
      level && model.reasoningLevels?.includes(level) ? level : model.reasoningLevels?.[0];
    return reasoningLevel !== undefined
      ? { modelId: model.id, reasoningLevel }
      : { modelId: model.id };
  }

  private async dispatchSend(
    id: string,
    payload: SubmissionPayload,
    mode: SendMode,
  ): Promise<void> {
    if (this.disposed || this.isBusy(id)) return;
    const selection = this.effectiveSelection(payload.selection ?? this.modelSelectionFor(id));
    if (!selection) return;
    const pending = this.startPendingSend(id, payload, mode, selection);
    let succeeded = false;
    try {
      const reply = await this.source.sendMessage(
        id,
        pending.text,
        selection,
        pending.controller.signal,
        pending.attachments.length > 0 ? pending.attachments : undefined,
        pending.turn ? undefined : this.historyForSend(id),
        this.turnObserverFor(id, pending),
        pending.turn,
      );
      if (this.pendingSends.get(id) !== pending || pending.committed) return;
      succeeded = true;
      runInAction(() => this.applyReply(id, pending, reply));
    } catch (error) {
      this.handleSendFailure(id, pending, error, selection);
    } finally {
      runInAction(() => {
        this.finishPendingSend(id, pending, succeeded);
        if (pending.committed && pending.controller.signal.reason === 'stop')
          this.releaseUnowned(pending.attachments);
        this.releaseInactiveTranscript(id);
      });
    }
  }

  private handleSendFailure(
    id: string,
    pending: PendingSend,
    error: unknown,
    selection: ModelSelection,
  ): void {
    if (this.pendingSends.get(id) !== pending || pending.committed) return;
    if (error instanceof WorkspaceSendError && error.kind === 'tutor') {
      if (selection.modelId !== undefined) void this.ensureTutorAccess(selection.modelId, true);
    }
    if (pending.controller.signal.aborted) {
      runInAction(() => this.settleStop(id, pending, error));
    } else this.recordSendFailure(id, pending, error);
  }

  private applyReply(id: string, pending: PendingSend, reply: WorkspaceReply | void): void {
    const { stream, turn } = pending;
    this.finishTurnStream(stream);
    this.rememberReasoning(id, pending);
    const entry = this.entryFor(id);
    const messages = reply
      ? appendReply(
          entry.messages,
          pending.learnerMessage,
          turn?.assistantMessageId ?? stream.messageId ?? this.nextMessageId(entry.messages),
          reply,
          stream.reasoning,
          stream.hasContent || stream.messageId !== null,
        )
      : entry.messages;
    this.patchSession(id, {
      messages,
      pendingMessage: null,
      streamingMessage: null,
      sendError: null,
      failedSubmission: null,
      restoredFailure: false,
      contextUsedTokens: reply?.contextUsedTokens ?? entry.contextUsedTokens,
    });
    if (turn?.create && reply && reply.persisted !== false) this.firstTurnCommitted(id);
    if (reply?.programApplied === true) void this.study.refreshLearning();
  }

  private firstTurnCommitted(id: string): void {
    // A task can finish before the first summary arrives. Never recreate the session on return.
    this.localSessionIds.delete(id);
    if (this.workspaceMounted && this.activeSessionId === id && !this.transcripts.has(id))
      void this.loadSession(id);
  }

  private settleStop(id: string, pending: PendingSend, error: unknown): void {
    const cancelled = error instanceof WorkspaceSendError && error.kind === 'cancelled';
    const partial = cancelled ? this.stopPendingTurn(id, pending) : null;
    if (partial) this.rememberReasoning(id, pending);
    const retained = !partial && pending.retryingRetained;
    this.patchSession(id, {
      pendingMessage: null,
      streamingMessage: null,
      ...(partial ? { messages: partial, failedSubmission: null, restoredFailure: false } : {}),
      sendError: cancelled && !retained ? null : workspaceSendReason(error, SHELL_SEND_ERROR),
    });
    this.finishPendingSend(id, pending, false);
    if (
      pending.turn?.create &&
      partial &&
      parseSlashCommand(pending.text)?.command.name !== 'program'
    )
      this.firstTurnCommitted(id);
    this.releaseUnowned(pending.attachments);
  }

  private turnObserverFor(id: string, pending: PendingSend): WorkspaceTurnObserver {
    return {
      onUpdate: (update) => {
        if (!this.isCurrentSend(id, pending.controller)) return;
        if (pending.stream.finished || pending.stream.stopped) return;
        this.acceptTurnUpdate(id, pending, update);
      },
      onComplete: (update) => {
        if (!this.isCurrentSend(id, pending.controller)) return;
        if (pending.stream.finished || pending.stream.stopped) return;
        this.absorbTurnCompletion(pending.stream, update);
      },
      onStopped: () => {
        if (!this.isCurrentSend(id, pending.controller)) return;
        this.finishTurnStream(pending.stream, true);
      },
    };
  }

  private acceptTurnUpdate(id: string, pending: PendingSend, update: WorkspaceTurnUpdate): void {
    const stream = pending.stream;
    const position: TurnPosition = {
      attempt: update.attempt,
      segment: update.segment,
      seq: update.seq,
    };
    if (stream.position !== null && compareTurnPosition(position, stream.position) <= 0) return;
    stream.position = position;
    stream.text = update.text;
    stream.reasoning = update.reasoning;
    stream.truncated = update.truncated;
    stream.hasContent = update.text.length > 0 || update.reasoning.length > 0;
    if (update.text.length > 0) stream.answerStarted = true;
    if (stream.hasContent && stream.messageId === null) {
      stream.messageId =
        pending.turn?.assistantMessageId ?? this.nextMessageId(this.entryFor(id).messages);
    }
    if (!stream.hasContent && stream.messageId === null) return;
    stream.pendingUpdate = update;
    this.scheduleTurnFlush(id, pending);
  }

  private absorbTurnCompletion(stream: StreamingTurn, update: WorkspaceTurnUpdate): void {
    this.cancelTurnFrame(stream);
    stream.pendingUpdate = null;
    stream.text = update.text;
    stream.reasoning = update.reasoning;
    stream.truncated = update.truncated;
    stream.hasContent = update.text.length > 0 || update.reasoning.length > 0;
    if (update.text.length > 0) stream.answerStarted = true;
  }

  private scheduleTurnFlush(id: string, pending: PendingSend): void {
    const stream = pending.stream;
    if (stream.cancelFrame !== null) return;
    stream.cancelFrame = this.scheduleFrame(() => {
      stream.cancelFrame = null;
      if (!this.isCurrentSend(id, pending.controller)) return;
      if (stream.finished || stream.stopped) return;
      this.flushTurnUpdate(id, pending);
    });
  }

  private flushTurnUpdate(id: string, pending: PendingSend): void {
    const stream = pending.stream;
    const update = stream.pendingUpdate;
    stream.pendingUpdate = null;
    if (update === null || this.disposed) return;
    runInAction(() => {
      if (!this.isCurrentSend(id, pending.controller)) return;
      if (stream.finished || stream.stopped) return;
      if (update.text.length === 0 && update.reasoning.length === 0) {
        if (stream.messageId !== null) this.streamingMessageIds.delete(stream.messageId);
        this.patchSession(id, { streamingMessage: null });
        return;
      }
      const messageId = stream.messageId ?? this.nextMessageId(this.entryFor(id).messages);
      stream.messageId = messageId;
      const message: ShellMessage = {
        id: messageId,
        role: 'assistant',
        text: update.text,
        ...(update.reasoning.length > 0 ? { reasoning: update.reasoning } : {}),
        ...(update.reasoning.length > 0 && !stream.answerStarted ? { reasoningActive: true } : {}),
        status: 'streaming',
      };
      this.streamingMessageIds.add(messageId);
      this.patchSession(id, { streamingMessage: message });
    });
  }

  private cancelTurnFrame(stream: StreamingTurn): void {
    const cancel = stream.cancelFrame;
    stream.cancelFrame = null;
    if (cancel !== null) cancel();
  }

  private finishTurnStream(stream: StreamingTurn, stopped = false): void {
    this.cancelTurnFrame(stream);
    stream.pendingUpdate = null;
    stream.finished = true;
    stream.stopped = stopped;
    if (stream.messageId !== null) this.streamingMessageIds.delete(stream.messageId);
  }

  private stopPendingTurn(id: string, pending: PendingSend): readonly ShellMessage[] | null {
    const stream = pending.stream;
    const hasContent = stream.hasContent || stream.text.length > 0 || stream.reasoning.length > 0;
    this.finishTurnStream(stream, true);
    if (!hasContent || (pending.turn && !stream.text)) return null;
    const entry = this.entryFor(id);
    const withLearner = [...entry.messages, pending.learnerMessage];
    const partial: ShellMessage = {
      id: stream.messageId ?? this.nextMessageId(withLearner),
      role: 'assistant',
      text: stream.text,
      ...(stream.reasoning.length > 0 ? { reasoning: stream.reasoning } : {}),
      status: 'stopped',
    };
    return [...withLearner, partial];
  }

  private async reloadStudySession(sessionId: string): Promise<void> {
    try {
      const session = await this.source.loadSession(sessionId);
      if (this.disposed || !this.transcripts.has(sessionId)) return;
      runInAction(() => this.applySession(session));
    } catch {
      // A transient reload failure leaves the live subscription to recover the transcript.
    }
  }

  private clearForExplicitDisconnect(): void {
    const attachments: ComposerAttachment[] = [...this.homeAttachments];
    for (const items of this.sessionAttachments.values()) attachments.push(...items);
    for (const accepted of this.acceptedAttachments.values())
      attachments.push(...accepted.values());
    for (const [id, pending] of Array.from(this.pendingSends.entries())) {
      this.finishTurnStream(pending.stream, true);
      this.finishPendingSend(id, pending, false);
      this.patchSession(id, { pendingMessage: null, streamingMessage: null });
      pending.controller.abort();
    }
    this.drafts.clear();
    this.draftRevisions.clear();
    this.sessionAttachments.clear();
    this.acceptedAttachments.clear();
    this.composerIntents.clear();
    this.failedTurns.clear();
    this.localReasoning.clear();
    this.homeDraft = '';
    this.homeAttachments = EMPTY_ATTACHMENTS;
    this.homeSelection = EMPTY_SELECTION;
    this.homeCommandError = null;
    this.historyIdentity = undefined;
    this.study.clearAll();
    this.exercises.clearAll();
    this.study.setConnectionIdentity(undefined);
    this.study.setConnected(false);
    this.studyConnectedSeen = false;
    this.tutorPrograms.clearAll();
    this.tutorPrograms.setConnectionIdentity(undefined);
    this.tutorAccessStates.clear();
    this.tutorConfirmErrors.clear();
    this.tutorConfirmBusy.clear();
    for (const modelId of Array.from(this.tutorAccessTokens.keys())) {
      this.tutorAccessTokens.set(modelId, (this.tutorAccessTokens.get(modelId) ?? 0) + 1);
    }
    this.tutorConnectedState = false;
    this.leaveActiveSession();
    this.releaseUnowned(attachments);
  }

  private historyForSend(id: string): readonly ShellMessage[] {
    const history: ShellMessage[] = [];
    for (const message of this.entryFor(id).messages) {
      if (message.role === 'study') continue;
      if (message.role === 'assistant' && message.status === 'stopped') continue;
      history.push({
        id: message.id,
        role: message.role,
        text: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
      });
    }
    return history;
  }

  private stepAcceptsAnswer(step: StudyStep): boolean {
    if (step.readOnly === true) return false;
    if (step.exercise !== undefined) {
      return isActiveExerciseStep(step) && exerciseStageAcceptsAnswer(step.exercise.stage);
    }
    if (learningDocumentOfStep(step) !== undefined) {
      if (step.phase !== 'awaiting_answer' || step.answer !== undefined) return false;
      return learningResponseBlockOfStep(step) !== undefined;
    }
    if (step.mode === 'recall') {
      return step.phase === 'awaiting_answer' || step.phase === 'discussing';
    }
    return step.phase === 'awaiting_answer' || step.phase === 'awaiting_assessment';
  }

  private studySlashActionFor(text: string): StudyStartAction | null {
    const parsed = parseSlashCommand(text);
    if (parsed === null) return null;
    return studySlashAction(parsed.command.name);
  }

  private studySelectionForSession(sessionId: string): ModelSelection {
    const saved = this.saved.get(sessionId);
    const raw = saved !== undefined ? savedSelection(saved) : this.modelSelectionFor(sessionId);
    return this.normalizedSelection(raw);
  }

  private clearComposerDraft(sessionId: string, text: string): void {
    if (this.draftFor(sessionId) === text) this.setDraft(sessionId, '');
    const step = this.study.activeStepFor(sessionId);
    if (step !== null && this.study.answerDraftFor(sessionId, step.id) === text) {
      this.study.setAnswerDraft(sessionId, step.id, '');
    }
  }

  private async dispatchStudySlash(sessionId: string, text: string): Promise<boolean> {
    const action = this.studySlashActionFor(text);
    if (action === null) return false;
    if (action === 'placement') {
      this.study.openPlacement(sessionId);
      this.clearComposerDraft(sessionId, text);
      return true;
    }
    const result = await this.startStudy(action, { sessionId });
    if (result !== null) this.clearComposerDraft(sessionId, text);
    return true;
  }

  private adoptStudySummary(summary: ChatSessionSummary): void {
    if (this.disposed) return;
    this.upsertSaved(summary);
    if (
      this.activeSessionId === summary.id &&
      this.workspaceMounted &&
      !this.transcripts.has(summary.id)
    ) {
      void this.loadSession(summary.id);
    }
  }
}
