// New file (not derived from Paseo): MobX study-step state above the shared daemon connection.
// Orchestrates manual study actions, draft ownership, confirmation reconciliation and learning
// graph/plan refresh. Never records mastery locally and never retries an uncertain confirmation
// until an authoritative lookup resolves whether the outcome was recorded.

import { LlmSettingsError, SyncRpcError } from '@ophinion/client/llm';
import { translateActive } from '@ophinion/ui/messages';
import {
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_DEFAULT_TOPIC,
  type ConceptInput,
  type LearningConceptView,
  type LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import {
  LEARNING_ANSWER_MAX_LENGTH,
  LEARNING_INPUT_MAX_LENGTH,
  learningAnswer,
  STUDY_STEP_ANSWER_MAX_LENGTH,
  type ChatSessionSummary,
  type ExerciseResult,
  type LearningAnswerBlock,
  type LearningBlock,
  type LearningChoiceBlock,
  type LearningDocument,
  type LearningInputBlock,
  type LearningMatchingBlock,
  type LearningMultiChoiceBlock,
  type LearningOrderingBlock,
  type StudyAction,
  type StudyConfirmRequest,
  type StudyEmptyReason,
  type StudyOutcome,
  type StudyResult,
  type StudyStartAction,
  type StudyStep,
} from '@ophinion/protocol/llm';
import { actionBound, makeObservable, observable, observableRef, runInAction } from 'mobx';
import { chatId } from '../shell/session-history';
import type { WorkspaceSession } from '../shell/workspace-source';

export interface StudyBackend {
  readonly identity: string | undefined;
  readonly connected: boolean;
  studyAction(args: StudyAction): Promise<StudyResult>;
  getActiveStudyStep(args: { sessionId?: string }): Promise<StudyResult>;
}

export interface StudyLearningBackend {
  readonly status: string;
  readonly error: string | null;
  readonly graph: readonly LearningConceptView[];
  readonly plan: readonly LearningPlanItem[];
  studyPending?: boolean;
  refresh(): Promise<void>;
  createConcept(concept: ConceptInput): Promise<void>;
}

export interface StudyNotice {
  readonly title: string;
  readonly message: string;
}

export interface StudyControllerOptions {
  readonly backend: () => StudyBackend | null;
  readonly learning: () => StudyLearningBackend | null;
  readonly onSessionSummary?: (summary: ChatSessionSummary) => void;
  readonly onRequestSessionReload?: (sessionId: string) => void;
  readonly makeId?: (prefix: 'concept' | 'operation') => string;
}

export interface SessionStudyState {
  readonly activeStep: StudyStep | null;
  readonly pending: StudyAction['kind'] | null;
  readonly error: StudyNotice | null;
  readonly errorStepId: string | null;
  readonly notice: StudyNotice | null;
  readonly noticeStepId: string | null;
  readonly empty: StudyEmptyReason | null;
  readonly confirmUncertain: boolean;
  readonly retryConfirmAvailable: boolean;
  readonly loaded: boolean;
  readonly uncertainStepId: string | null;
  readonly uncertainOutcome: StudyOutcome | null;
  readonly uncertainAction: StudyConfirmRequest | null;
  readonly unsettledAnswer: UnsettledAnswer | null;
  readonly inFlightConfirm: StudyConfirmRequest | null;
  readonly detachedActiveStepId: string | null;
}

export interface UnsettledAnswer {
  readonly stepId: string;
  readonly revision: number;
  readonly answer: string;
  readonly draftRevision: number;
  readonly occurrenceId?: string;
}

export interface StudyAnswerOptions {
  /** Encoded route id explicitly selected for paid review; omitted never requests review. */
  readonly reviewModelId?: string;
  /** Ordered opaque option IDs for a structured response; `answer` is empty with a selection. */
  readonly selection?: readonly string[];
  /** Manual free-text fallback for a document whose specialist widget is unavailable. */
  readonly manualFallback?: boolean;
}

export type LearningSelectionBlock =
  LearningChoiceBlock | LearningMultiChoiceBlock | LearningOrderingBlock | LearningMatchingBlock;

export type LearningTextBlock = LearningInputBlock | LearningAnswerBlock;

export type LearningResponseBlock = LearningSelectionBlock | LearningTextBlock;

export function learningDocumentOfStep(step: StudyStep): LearningDocument | undefined {
  return step.tutorRequest?.document;
}

export function learningResponseBlockOfStep(step: StudyStep): LearningResponseBlock | undefined {
  const blocks = learningDocumentOfStep(step)?.blocks;
  if (blocks === undefined) return undefined;
  for (const block of blocks) {
    if (
      block.kind === 'choice' ||
      block.kind === 'multiChoice' ||
      block.kind === 'ordering' ||
      block.kind === 'matching' ||
      block.kind === 'input' ||
      block.kind === 'answer'
    ) {
      return block;
    }
  }
  return undefined;
}

export function isLearningSelectionBlock(
  block: LearningResponseBlock | undefined,
): block is LearningSelectionBlock {
  return (
    block !== undefined &&
    (block.kind === 'choice' ||
      block.kind === 'multiChoice' ||
      block.kind === 'ordering' ||
      block.kind === 'matching')
  );
}

export function isLearningTextBlock(
  block: LearningResponseBlock | undefined,
): block is LearningTextBlock {
  return block !== undefined && (block.kind === 'input' || block.kind === 'answer');
}

export function learningBlockWidgetId(block: LearningBlock): string | undefined {
  if (!('widget' in block) || block.widget === undefined) return undefined;
  return `${block.widget.owner}/${block.widget.name}@${block.widget.version}`;
}

export function learningTextLimitOfBlock(block: LearningTextBlock): number {
  return block.kind === 'input' ? LEARNING_INPUT_MAX_LENGTH : LEARNING_ANSWER_MAX_LENGTH;
}

export function learningSelectionAnswer(
  step: StudyStep,
  selection: readonly string[],
): string | undefined {
  const document = learningDocumentOfStep(step);
  if (document === undefined) return undefined;
  return learningAnswer(document, selection);
}

export interface StudyAnswerOutcome {
  readonly result: StudyResult;
  readonly operationId: string;
}

interface PreparedAnswer {
  readonly actionAnswer: string;
  readonly actionSelection?: string[];
  readonly derivedAnswer: string;
  readonly reviewModelId?: string;
  readonly occurrenceId?: string;
}

type AnswerPreparation =
  | { readonly ok: true; readonly value: PreparedAnswer }
  | { readonly ok: false; readonly notice: StudyNotice };

const EMPTY_SESSION_STATE: SessionStudyState = Object.freeze({
  activeStep: null,
  pending: null,
  error: null,
  errorStepId: null,
  notice: null,
  noticeStepId: null,
  empty: null,
  confirmUncertain: false,
  retryConfirmAvailable: false,
  loaded: false,
  uncertainStepId: null,
  uncertainOutcome: null,
  uncertainAction: null,
  unsettledAnswer: null,
  inFlightConfirm: null,
  detachedActiveStepId: null,
});

export const STUDY_NOT_CONNECTED_NOTICE: StudyNotice = Object.freeze({
  title: 'Disconnected',
  message: 'Connect to the daemon to study. Open Models to connect.',
});
export const STUDY_PENDING_DISABLED_REASON = 'Wait for the current study action to finish.';
export const STUDY_CONNECTION_LOST_NOTICE: StudyNotice = Object.freeze({
  title: 'Connection lost',
  message: 'The study action was interrupted. Reconnect and check the step before trying again.',
});
export const STUDY_CONFIRM_UNRESOLVED_REASON = 'Checking the recorded outcome before continuing.';
export const STUDY_CONFIRM_UNCERTAIN_NOTICE: StudyNotice = Object.freeze({
  title: 'Confirmation not confirmed',
  message:
    'The confirmation could not be confirmed. Checking the recorded outcome before retrying.',
});
export const STUDY_CONFIRM_OFFLINE_NOTICE: StudyNotice = Object.freeze({
  title: 'Confirmation not confirmed',
  message:
    'The connection was lost before confirmation was known. Reconnect to check the outcome before retrying.',
});
export const STUDY_CONFIRM_NOT_RECORDED_NOTICE: StudyNotice = Object.freeze({
  title: 'Confirmation was not recorded',
  message: 'The confirmation was not recorded. Check the step and try confirming again.',
});
export const STUDY_CHANGE_REFUSED_NOTICE: StudyNotice = Object.freeze({
  title: 'Change refused',
  message: 'The study change was refused. Your draft is kept; try again.',
});
export const STUDY_CONFIRM_REFUSED_NOTICE: StudyNotice = Object.freeze({
  title: 'Confirmation refused',
  message: 'The study change was refused. Your draft is kept; try again.',
});
export const STUDY_CONFLICT_NOTICE: StudyNotice = Object.freeze({
  title: 'Step changed',
  message:
    'This step changed or is no longer eligible. Your draft is kept. Review the step and try again.',
});
export const STUDY_STEP_UNAVAILABLE_NOTICE: StudyNotice = Object.freeze({
  title: 'Step unavailable',
  message: 'This study step is no longer available. Refresh to see the latest plan.',
});
export const STUDY_START_BUSY_REPLY_NOTICE: StudyNotice = Object.freeze({
  title: 'Session busy',
  message: 'Wait for the current reply to finish before starting a step.',
});
export const STUDY_ANSWER_REQUIRED_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer required',
  message: 'Enter an answer before submitting.',
});
export const STUDY_ANSWER_TOO_LONG_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer too long',
  message: `Keep your answer to ${STUDY_STEP_ANSWER_MAX_LENGTH} characters or fewer.`,
});
export const STUDY_INPUT_TOO_LONG_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer too long',
  message: `Keep your answer to ${LEARNING_INPUT_MAX_LENGTH} characters or fewer.`,
});
export const STUDY_SELECTION_REQUIRED_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer required',
  message: 'Complete your selection before submitting.',
});
export const STUDY_SELECTION_REQUIRED_REASON = 'Complete your selection before submitting.';
export const STUDY_STALE_ANSWER_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer changed',
  message: 'Submit your revised answer before confirming.',
});
export const STUDY_ASSESSMENT_REQUIRED_NOTICE: StudyNotice = Object.freeze({
  title: 'Assessment required',
  message: 'Choose an assessment before confirming.',
});
export const STUDY_ANSWER_UNCERTAIN_NOTICE: StudyNotice = Object.freeze({
  title: 'Answer not saved',
  message: 'The answer could not be confirmed. Check the connection before trying again.',
});
export const STUDY_REFRESH_FAILED_MESSAGE = 'Could not refresh learning data. Try again.';
export const STUDY_ADVANCE_REFRESH_REASON = 'Wait for your plan to refresh before continuing.';
export const STUDY_LEARNING_UNAVAILABLE_MESSAGE =
  'Learning data is unavailable. Connect to the daemon and try again.';
export const STUDY_SESSION_DELETE_BLOCKED_ERROR =
  'Wait for the current study action or confirmation to finish before deleting this session.';

export const CONCEPT_TITLE_REQUIRED_ERROR = 'Enter a concept title.';
export const CONCEPT_TITLE_TOO_LONG_ERROR = `Keep the title to ${LEARNING_CONCEPT_TITLE_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_REFERENCE_TOO_LONG_ERROR = `Keep the reference to ${LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_SAVE_REFUSED_ERROR =
  'The concept could not be saved. Check the details and try again.';
export const CONCEPT_SAVE_UNCERTAIN_ERROR =
  'The concept save could not be confirmed. Refresh to check before trying again.';
export const CONCEPT_SAVE_NOT_CONFIRMED_ERROR =
  'The concept is not confirmed in your plan yet. Refresh to check again.';
export const CONCEPT_SAVE_PENDING_CHECK_REASON =
  'Refresh to check the concept before saving again.';

type StudyStatePatch = Partial<{
  -readonly [K in keyof SessionStudyState]: SessionStudyState[K];
}>;

const OUTCOMES: readonly StudyOutcome[] = Object.freeze(['correct', 'partial', 'incorrect']);
const REFUSAL_CODES: Readonly<Record<string, true>> = Object.freeze({
  invalid_request: true,
  conflict: true,
  not_found: true,
  unauthorized: true,
  permission_denied: true,
  rejected: true,
  too_large: true,
  unsupported: true,
});
const EMPTY_STEP_IDS: readonly string[] = Object.freeze([]);
const EMPTY_LEARNING_SELECTION: readonly string[] = Object.freeze([]);

interface Failure {
  readonly kind: 'refusal' | 'uncertain';
  readonly code: string | null;
  readonly domainCode: string | null;
}

interface Capture {
  readonly lifecycle: number;
  readonly identity: string | undefined;
}

interface RefreshCapture extends Capture {
  readonly epoch: number;
}

function isStudyOutcome(value: unknown): value is StudyOutcome {
  return typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value);
}

function isUnfinishedPhase(phase: StudyStep['phase']): boolean {
  return phase !== 'completed' && phase !== 'skipped';
}

interface FailureEnvelope {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly domainCode?: string;
}

function envelopeFromRecord(envelope: unknown): FailureEnvelope | null {
  if (typeof envelope !== 'object' || envelope === null) return null;
  if (!('code' in envelope) || typeof envelope.code !== 'string') return null;
  const message =
    'message' in envelope && typeof envelope.message === 'string' ? envelope.message : '';
  const retryable = 'retryable' in envelope && envelope.retryable === true;
  const domainCode =
    'domainCode' in envelope && typeof envelope.domainCode === 'string'
      ? envelope.domainCode
      : undefined;
  return {
    code: envelope.code,
    message,
    retryable,
    ...(domainCode !== undefined ? { domainCode } : {}),
  };
}

function envelopeOf(error: unknown): FailureEnvelope | null {
  if (error instanceof LlmSettingsError || error instanceof SyncRpcError) {
    return envelopeFromRecord(error.envelope);
  }
  if (typeof error !== 'object' || error === null || !('envelope' in error)) return null;
  return envelopeFromRecord(error.envelope);
}

function writeFailureOf(error: unknown): Failure | null {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return null;
  const { kind } = error;
  if (kind !== 'refused' && kind !== 'uncertain') return null;
  const domainCode =
    'domainCode' in error && typeof error.domainCode === 'string' && error.domainCode.length > 0
      ? error.domainCode
      : null;
  return kind === 'uncertain'
    ? { kind: 'uncertain', code: 'unavailable', domainCode }
    : { kind: 'refusal', code: 'rejected', domainCode };
}

function classifyFailure(error: unknown): Failure {
  const writeFailure = writeFailureOf(error);
  if (writeFailure !== null) return writeFailure;
  const envelope = envelopeOf(error);
  if (envelope === null) {
    // Unknown failures (transport teardown, aborted request) have an unknown outcome.
    return { kind: 'uncertain', code: null, domainCode: null };
  }
  const definitelyNotSent =
    envelope.code === 'unavailable' && envelope.message === 'Not connected to the daemon';
  const refusal = definitelyNotSent || REFUSAL_CODES[envelope.code] === true;
  return {
    kind: refusal ? 'refusal' : 'uncertain',
    code: envelope.code,
    domainCode: envelope.domainCode ?? null,
  };
}

function newerStep(previous: StudyStep | null, incoming: StudyStep): StudyStep {
  if (previous === null || previous.id !== incoming.id) return incoming;
  return incoming.revision >= previous.revision ? incoming : previous;
}

function startFailureNotice(info: Failure): StudyNotice {
  if (info.code === 'conflict') return STUDY_START_BUSY_REPLY_NOTICE;
  if (info.kind === 'uncertain') {
    return {
      title: 'Study action failed',
      message: 'The study action could not be confirmed. Check the connection and try again.',
    };
  }
  return STUDY_CHANGE_REFUSED_NOTICE;
}

function outcomeNotice(outcome: StudyOutcome, alreadyRecorded: boolean): StudyNotice {
  let outcomeId: 'outcomeCorrect' | 'outcomePartial' | 'outcomeIncorrect' = 'outcomeIncorrect';
  if (outcome === 'correct') outcomeId = 'outcomeCorrect';
  else if (outcome === 'partial') outcomeId = 'outcomePartial';
  const outcomeLabel = translateActive(outcomeId);
  return alreadyRecorded
    ? {
        title: translateActive('outcomeAlreadyRecordedTitle'),
        message: translateActive('outcomeAlreadyRecordedAs', { outcome: outcomeLabel }),
      }
    : {
        title: translateActive('outcomeRecordedTitle'),
        message: translateActive('outcomeRecordedAs', { outcome: outcomeLabel }),
      };
}

/**
 * One MobX study controller bound to a daemon connection identity. Session state is keyed by chat
 * session id; answer drafts and latest step projections are kept per step so late responses from a
 * retired connection cannot overwrite the current one.
 */
export class StudyController {
  globalActiveStep: StudyStep | null = null;
  globalActiveSession: ChatSessionSummary | null = null;
  globalLoading = false;
  globalLoaded = false;
  globalError: StudyNotice | null = null;
  globalEmpty: StudyEmptyReason | null = null;

  placementOpen = false;
  placementSessionId: string | null = null;
  placementBusyConceptId: string | null = null;
  placementError: StudyNotice | null = null;

  refreshing = false;
  refreshError: string | null = null;

  firstConceptTitle = '';
  firstConceptReference = '';
  firstConceptTitleError: string | null = null;
  firstConceptReferenceError: string | null = null;
  firstConceptError: string | null = null;
  firstConceptSaving = false;
  firstConceptSaved = false;
  firstConceptUncertain = false;
  firstConceptConfirmed = false;

  private readonly options: StudyControllerOptions;
  private readonly states = observable.map<string, SessionStudyState>(undefined, { deep: false });
  private readonly latestSteps = observable.map<string, StudyStep>(undefined, { deep: false });
  private readonly sessionStepIds = observable.map<string, readonly string[]>(undefined, {
    deep: false,
  });
  private readonly answerDrafts = observable.map<string, string>();
  private readonly learningSelections = observable.map<string, readonly string[]>(undefined, {
    deep: false,
  });
  private readonly answerDraftRevisions = new Map<string, number>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly actionTokens = new Map<string, number>();
  private readonly startTokens = new Map<string, number>();
  private refreshPromise: Promise<void> | null = null;
  private refreshEpoch = 0;
  private globalEpoch = 0;
  private lifecycle = 0;
  private identity: string | undefined = undefined;
  private writeDepth = 0;
  private firstConceptId: string | null = null;
  private connectedState = false;
  private disposed = false;

  constructor(options: StudyControllerOptions) {
    this.options = options;
    makeObservable(this, {
      globalActiveStep: observableRef,
      globalActiveSession: observableRef,
      globalLoading: observableRef,
      globalLoaded: observableRef,
      globalError: observableRef,
      globalEmpty: observableRef,
      placementOpen: observableRef,
      placementSessionId: observableRef,
      placementBusyConceptId: observableRef,
      placementError: observableRef,
      refreshing: observableRef,
      refreshError: observableRef,
      firstConceptTitle: observableRef,
      firstConceptReference: observableRef,
      firstConceptTitleError: observableRef,
      firstConceptReferenceError: observableRef,
      firstConceptError: observableRef,
      firstConceptSaving: observableRef,
      firstConceptSaved: observableRef,
      firstConceptUncertain: observableRef,
      firstConceptConfirmed: observableRef,
      setConnectionIdentity: actionBound,
      noteReconnected: actionBound,
      setConnected: actionBound,
      noteConnectionLost: actionBound,
      clearAll: actionBound,
      clearSession: actionBound,
      dispose: actionBound,
      ensureGlobal: actionBound,
      syncSession: actionBound,
      applySnapshot: actionBound,
      applyExerciseResult: actionBound,
      start: actionBound,
      begin: actionBound,
      reveal: actionBound,
      skip: actionBound,
      answer: actionBound,
      confirm: actionBound,
      refreshLearning: actionBound,
      setAnswerDraft: actionBound,
      setLearningSelection: actionBound,
      openPlacement: actionBound,
      closePlacement: actionBound,
      setPlacementBusy: actionBound,
      setPlacementError: actionBound,
      setGlobalError: actionBound,
      recordGlobalEmpty: actionBound,
      updateFirstConceptTitle: actionBound,
      updateFirstConceptReference: actionBound,
      saveFirstConcept: actionBound,
    });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  // -------------------------------------------------------------------------
  // Environment and identity
  // -------------------------------------------------------------------------

  setConnectionIdentity(identity: string | undefined): void {
    if (this.disposed) return;
    if (this.identity === identity) return;
    const previous = this.identity;
    this.identity = identity;
    this.lifecycle += 1;
    if (previous !== undefined && previous !== identity) this.clearAllState(identity);
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    if (connected === this.connectedState) return;
    const previous = this.connectedState;
    this.connectedState = connected;
    if (connected) {
      this.noteReconnected();
    } else if (previous) {
      this.noteConnectionLost();
    }
  }

  noteReconnected(): void {
    if (this.disposed) return;
    void this.ensureGlobal(true);
    for (const sessionId of Array.from(this.states.keys())) {
      const state = this.stateFor(sessionId);
      if (state.confirmUncertain) void this.reconcileUncertain(sessionId);
      else if (state.unsettledAnswer !== null || state.activeStep?.exercise !== undefined) {
        void this.syncSession(sessionId);
      }
    }
  }

  /** Clears in-flight action markers so a lost connection never leaves the workspace pending. */
  noteConnectionLost(): void {
    if (this.disposed) return;
    for (const [sessionId, state] of Array.from(this.states.entries())) {
      if (state.pending === null) continue;
      this.actionTokens.set(sessionId, (this.actionTokens.get(sessionId) ?? 0) + 1);
      this.startTokens.set(sessionId, (this.startTokens.get(sessionId) ?? 0) + 1);
      if (state.pending === 'confirm' && state.inFlightConfirm !== null) {
        const action = state.inFlightConfirm;
        this.states.set(sessionId, {
          ...state,
          pending: null,
          inFlightConfirm: null,
          confirmUncertain: true,
          retryConfirmAvailable: false,
          uncertainStepId: action.stepId,
          uncertainOutcome: action.outcome,
          uncertainAction: action,
          error: STUDY_CONFIRM_OFFLINE_NOTICE,
          errorStepId: action.stepId,
        });
        continue;
      }
      this.states.set(sessionId, {
        ...state,
        pending: null,
        inFlightConfirm: null,
        error:
          state.pending === 'answer' ? STUDY_ANSWER_UNCERTAIN_NOTICE : STUDY_CONNECTION_LOST_NOTICE,
        errorStepId: state.activeStep?.id ?? state.errorStepId,
      });
    }
    this.globalLoading = false;
    this.placementBusyConceptId = null;
    this.refreshing = false;
  }

  private capture(): Capture {
    const backend = this.options.backend();
    return { lifecycle: this.lifecycle, identity: backend?.identity };
  }

  private isCurrent(capture: Capture): boolean {
    if (this.disposed || capture.lifecycle !== this.lifecycle) return false;
    return (this.options.backend()?.identity ?? undefined) === capture.identity;
  }

  private nextId(prefix: 'concept' | 'operation'): string {
    const makeId = this.options.makeId;
    return makeId ? makeId(prefix) : chatId(prefix);
  }

  private beginWrite(): void {
    this.writeDepth += 1;
    const learning = this.options.learning();
    if (learning !== null) learning.studyPending = true;
  }

  private endWrite(): void {
    if (this.writeDepth > 0) this.writeDepth -= 1;
    if (this.writeDepth === 0) {
      const learning = this.options.learning();
      if (learning !== null) learning.studyPending = false;
    }
  }

  private clearAllState(nextIdentity: string | undefined): void {
    this.globalEpoch += 1;
    this.refreshEpoch += 1;
    this.globalActiveStep = null;
    this.globalActiveSession = null;
    this.globalLoading = false;
    this.globalLoaded = false;
    this.globalError = null;
    this.globalEmpty = null;
    this.placementOpen = false;
    this.placementSessionId = null;
    this.placementBusyConceptId = null;
    this.placementError = null;
    this.refreshing = false;
    this.refreshError = null;
    this.refreshPromise = null;
    this.resetFirstConceptForm();
    this.states.clear();
    this.latestSteps.clear();
    this.sessionStepIds.clear();
    this.answerDrafts.clear();
    this.learningSelections.clear();
    this.answerDraftRevisions.clear();
    this.sessionEpochs.clear();
    this.actionTokens.clear();
    this.startTokens.clear();
    this.identity = nextIdentity;
  }

  private resetFirstConceptForm(): void {
    this.firstConceptTitle = '';
    this.firstConceptReference = '';
    this.firstConceptTitleError = null;
    this.firstConceptReferenceError = null;
    this.firstConceptError = null;
    this.firstConceptSaving = false;
    this.firstConceptSaved = false;
    this.firstConceptUncertain = false;
    this.firstConceptConfirmed = false;
    this.firstConceptId = null;
  }

  // -------------------------------------------------------------------------
  // Readable state
  // -------------------------------------------------------------------------

  stateFor(sessionId: string): SessionStudyState {
    return this.states.get(sessionId) ?? EMPTY_SESSION_STATE;
  }

  activeStepFor(sessionId: string): StudyStep | null {
    return this.stateFor(sessionId).activeStep;
  }

  isDetachedActiveStep(sessionId: string, stepId: string): boolean {
    return this.stateFor(sessionId).detachedActiveStepId === stepId;
  }

  /** Latest known revision of a step, including completed/skipped projections. */
  latestStepFor(step: StudyStep): StudyStep {
    const latest = this.latestSteps.get(step.id);
    if (latest === undefined) return step;
    return latest.revision >= step.revision ? latest : step;
  }

  latestStepById(stepId: string): StudyStep | null {
    return this.latestSteps.get(stepId) ?? null;
  }

  trackedStepIdsFor(sessionId: string): readonly string[] {
    return this.sessionStepIds.get(sessionId) ?? EMPTY_STEP_IDS;
  }

  stepForMessage(sessionId: string, step: StudyStep): StudyStep {
    const state = this.stateFor(sessionId);
    if (state.activeStep?.id === step.id) {
      return state.activeStep.revision > step.revision ? state.activeStep : step;
    }
    return this.latestStepFor(step);
  }

  answerDraftKey(sessionId: string, stepId: string): string {
    return `${sessionId}\u0000${stepId}`;
  }

  answerDraftFor(sessionId: string, stepId: string): string {
    return this.answerDrafts.get(this.answerDraftKey(sessionId, stepId)) ?? '';
  }

  private learningSelectionKey(sessionId: string, occurrenceId: string, revision: number): string {
    return `${sessionId}\u0000${occurrenceId}\u0000${revision}`;
  }

  learningSelectionFor(sessionId: string, step: StudyStep): readonly string[] {
    const document = learningDocumentOfStep(step);
    if (document === undefined) return EMPTY_LEARNING_SELECTION;
    return (
      this.learningSelections.get(
        this.learningSelectionKey(sessionId, document.occurrenceId, step.revision),
      ) ?? EMPTY_LEARNING_SELECTION
    );
  }

  setLearningSelection(sessionId: string, step: StudyStep, selection: readonly string[]): void {
    if (this.disposed) return;
    const document = learningDocumentOfStep(step);
    if (document === undefined) return;
    const key = this.learningSelectionKey(sessionId, document.occurrenceId, step.revision);
    const previous = this.learningSelections.get(key);
    const next = selection.length === 0 ? EMPTY_LEARNING_SELECTION : Object.freeze([...selection]);
    if (
      previous !== undefined &&
      previous.length === next.length &&
      previous.every((id, index) => id === next[index])
    ) {
      return;
    }
    runInAction(() => {
      if (next.length === 0) this.learningSelections.delete(key);
      else this.learningSelections.set(key, next);
    });
  }

  private clearLearningSelectionForStep(sessionId: string, step: StudyStep): void {
    const document = learningDocumentOfStep(step);
    if (document === undefined) return;
    this.learningSelections.delete(
      this.learningSelectionKey(sessionId, document.occurrenceId, step.revision),
    );
  }

  private clearLearningSelectionsForOccurrence(sessionId: string, occurrenceId: string): void {
    const prefix = `${sessionId}\u0000${occurrenceId}\u0000`;
    for (const key of Array.from(this.learningSelections.keys())) {
      if (key.startsWith(prefix)) this.learningSelections.delete(key);
    }
  }

  private pruneLearningSelections(
    sessionId: string,
    occurrenceId: string,
    keepRevision: number,
  ): void {
    const prefix = `${sessionId}\u0000${occurrenceId}\u0000`;
    for (const key of Array.from(this.learningSelections.keys())) {
      if (!key.startsWith(prefix)) continue;
      if (key !== `${prefix}${keepRevision}`) this.learningSelections.delete(key);
    }
  }

  private answerDraftRevision(sessionId: string, stepId: string): number {
    return this.answerDraftRevisions.get(this.answerDraftKey(sessionId, stepId)) ?? 0;
  }

  hasUnsubmittedAnswer(sessionId: string, step: StudyStep): boolean {
    const draft = this.answerDraftFor(sessionId, step.id);
    if (draft.trim().length === 0) return false;
    return draft !== (step.answer ?? '');
  }

  setAnswerDraft(sessionId: string, stepId: string, text: string): void {
    if (this.disposed) return;
    const key = this.answerDraftKey(sessionId, stepId);
    const previous = this.answerDrafts.get(key) ?? '';
    if (previous === text) return;
    runInAction(() => {
      if (text.length === 0) this.answerDrafts.delete(key);
      else this.answerDrafts.set(key, text);
      this.answerDraftRevisions.set(key, this.answerDraftRevision(sessionId, stepId) + 1);
      const state = this.stateFor(sessionId);
      if (
        state.errorStepId === stepId &&
        !state.confirmUncertain &&
        state.error !== null &&
        state.error.title === 'Answer changed'
      ) {
        this.patchState(sessionId, { error: null, errorStepId: null });
      }
    });
  }

  private clearAnswerDraft(sessionId: string, stepId: string): void {
    const key = this.answerDraftKey(sessionId, stepId);
    this.answerDrafts.delete(key);
    this.answerDraftRevisions.set(key, this.answerDraftRevision(sessionId, stepId) + 1);
  }

  private patchState(sessionId: string, patch: StudyStatePatch): SessionStudyState {
    const next = { ...this.stateFor(sessionId), ...patch };
    this.states.set(sessionId, next);
    return next;
  }

  private clearPending(sessionId: string, kind: StudyAction['kind'] | 'answer'): void {
    const state = this.states.get(sessionId);
    if (state === undefined || state.pending !== kind) return;
    this.states.set(sessionId, { ...state, pending: null, inFlightConfirm: null });
  }

  private clearSessionStepIds(sessionId: string): void {
    const ids = this.sessionStepIds.get(sessionId);
    if (ids === undefined) return;
    this.sessionStepIds.delete(sessionId);
    for (const id of ids) {
      const stillReferenced = Array.from(this.sessionStepIds.values()).some((list) =>
        list.includes(id),
      );
      if (!stillReferenced) this.latestSteps.delete(id);
    }
  }

  private trackStep(sessionId: string, stepId: string): void {
    const ids = this.sessionStepIds.get(sessionId) ?? EMPTY_STEP_IDS;
    if (ids.includes(stepId)) return;
    this.sessionStepIds.set(sessionId, [...ids, stepId]);
  }

  private recordStep(sessionId: string, step: StudyStep): void {
    const previous = this.latestSteps.get(step.id);
    if (previous === undefined || step.revision >= previous.revision) {
      this.latestSteps.set(step.id, step);
      const occurrenceId = learningDocumentOfStep(step)?.occurrenceId;
      if (occurrenceId !== undefined) {
        this.pruneLearningSelections(sessionId, occurrenceId, step.revision);
      }
    }
    this.trackStep(sessionId, step.id);
  }

  // -------------------------------------------------------------------------
  // Global active lookup
  // -------------------------------------------------------------------------

  setGlobalError(error: StudyNotice | null): void {
    if (this.disposed) return;
    this.globalError = error;
  }

  recordGlobalEmpty(empty: StudyEmptyReason | null): void {
    if (this.disposed) return;
    this.globalEmpty = empty;
  }

  async ensureGlobal(force = false): Promise<void> {
    if (this.disposed) return;
    const backend = this.options.backend();
    if (backend === null || !backend.connected) {
      this.globalLoading = false;
      return;
    }
    if (this.globalLoading) return;
    if (!force && this.globalLoaded && this.globalError === null) return;
    this.globalEpoch += 1;
    const epoch = this.globalEpoch;
    const capture = this.capture();
    runInAction(() => {
      this.globalLoading = true;
      this.globalError = null;
    });
    let result: StudyResult | null = null;
    try {
      result = await backend.getActiveStudyStep({});
    } catch (error) {
      if (this.disposed || epoch !== this.globalEpoch || !this.isCurrent(capture)) return;
      runInAction(() => {
        this.globalLoading = false;
        this.globalError = this.lookupFailureNotice(error);
      });
      return;
    }
    if (this.disposed || epoch !== this.globalEpoch || !this.isCurrent(capture)) return;
    runInAction(() => {
      this.globalLoading = false;
      this.globalLoaded = true;
      this.globalError = null;
      if (result?.step !== undefined && result.session !== undefined) {
        this.recordStep(result.session.id, result.step);
        this.globalActiveStep = isUnfinishedPhase(result.step.phase) ? result.step : null;
        this.globalActiveSession = result.session;
      } else {
        this.globalActiveStep = null;
        this.globalActiveSession = null;
      }
    });
  }

  private lookupFailureNotice(error: unknown): StudyNotice {
    const failure = classifyFailure(error);
    if (failure.kind === 'refusal' && failure.code === 'unavailable') {
      return STUDY_NOT_CONNECTED_NOTICE;
    }
    if (failure.kind === 'uncertain') {
      return {
        title: 'Study update failed',
        message: 'Could not load the current study state. Check the connection and try again.',
      };
    }
    return {
      title: 'Study update failed',
      message: 'Could not load the current study state. Refresh and try again.',
    };
  }

  // -------------------------------------------------------------------------
  // Authoritative active-step sync and transcript snapshots
  // -------------------------------------------------------------------------

  async syncSession(sessionId: string, preserveActive = false): Promise<void> {
    if (this.disposed || sessionId.length === 0) return;
    const backend = this.options.backend();
    if (backend === null || !backend.connected) return;
    const epoch = (this.sessionEpochs.get(sessionId) ?? 0) + 1;
    this.sessionEpochs.set(sessionId, epoch);
    const capture = this.capture();
    let result: StudyResult;
    try {
      result = await backend.getActiveStudyStep({ sessionId });
    } catch {
      return;
    }
    if (this.disposed || !this.isCurrent(capture) || this.sessionEpochs.get(sessionId) !== epoch) {
      return;
    }
    runInAction(() => {
      if (result.session !== undefined) this.options.onSessionSummary?.(result.session);
      const state = this.stateFor(sessionId);
      const snapshotStep = result.step ?? null;
      if (snapshotStep !== null) {
        this.recordStep(sessionId, snapshotStep);
      }
      if (state.pending === null && !state.confirmUncertain) {
        let nextActive: StudyStep | null = null;
        if (snapshotStep !== null && isUnfinishedPhase(snapshotStep.phase)) {
          nextActive = snapshotStep;
        } else if (preserveActive) {
          nextActive = state.activeStep;
        }
        this.patchState(sessionId, {
          activeStep: nextActive,
          loaded: true,
          ...(nextActive !== null ? { empty: null } : {}),
        });
      } else {
        this.patchState(sessionId, { loaded: true });
      }
      this.reconcileUnsettledAnswer(sessionId);
      if (snapshotStep !== null) this.resolveUncertainFromStep(sessionId, snapshotStep);
    });
  }

  applySnapshot(sessionId: string, session: WorkspaceSession): void {
    if (this.disposed) return;
    const messageSteps: StudyStep[] = [];
    for (const message of session.messages) {
      if (message.role === 'study' && message.step !== undefined) {
        messageSteps.push(message.step as StudyStep);
      }
    }
    const activeStep = session.activeStep ?? null;
    // eslint-disable-next-line sonarjs/cognitive-complexity -- merges transcript steps and active state
    runInAction(() => {
      const presentIds = new Set<string>();
      for (const step of messageSteps) {
        presentIds.add(step.id);
        this.recordStep(sessionId, step);
      }
      if (activeStep !== null) {
        presentIds.add(activeStep.id);
        this.recordStep(sessionId, activeStep);
      }
      // Tracked action-result steps disappear from the synthetic list once the transcript has them.
      const tracked = this.sessionStepIds.get(sessionId) ?? EMPTY_STEP_IDS;
      const remaining = tracked.filter((id) => !presentIds.has(id));
      if (remaining.length === 0) this.sessionStepIds.delete(sessionId);
      else this.sessionStepIds.set(sessionId, remaining);

      if (session.summary !== undefined) this.options.onSessionSummary?.(session.summary);
      const state = this.stateFor(sessionId);
      if (state.confirmUncertain) {
        for (const step of messageSteps) {
          if (step.id === state.uncertainStepId && step.phase === 'completed') {
            this.resolveConfirmed(sessionId, step, false);
            break;
          }
        }
      }
      const after = this.stateFor(sessionId);
      let nextActive = after.activeStep;
      if (after.pending === null) {
        if (after.confirmUncertain) {
          if (activeStep !== null && after.uncertainStepId === activeStep.id) {
            nextActive = newerStep(after.activeStep, activeStep);
          }
        } else if (activeStep !== null) {
          nextActive = newerStep(after.activeStep, activeStep);
        } else {
          nextActive = null;
        }
      } else if (after.activeStep === null && activeStep !== null) {
        nextActive = activeStep;
      }
      const detachedActiveStepId =
        nextActive !== null && !messageSteps.some((step) => step.id === nextActive.id)
          ? nextActive.id
          : null;
      this.patchState(sessionId, {
        activeStep: nextActive,
        detachedActiveStepId,
        loaded: true,
        ...(activeStep !== null ? { empty: null } : {}),
      });
      this.reconcileUnsettledAnswer(sessionId);
    });
  }

  private reconcileUnsettledAnswer(sessionId: string): void {
    const state = this.stateFor(sessionId);
    const unsettled = state.unsettledAnswer;
    if (unsettled === null) return;
    const step = this.latestSteps.get(unsettled.stepId);
    if (step === undefined || step.revision <= unsettled.revision) return;
    const stored = step.answer ?? '';
    if (stored !== unsettled.answer) return;
    if (unsettled.occurrenceId !== undefined) {
      this.clearLearningSelectionsForOccurrence(sessionId, unsettled.occurrenceId);
    }
    const key = this.answerDraftKey(sessionId, unsettled.stepId);
    const draftRevision = this.answerDraftRevisions.get(key) ?? 0;
    if (draftRevision === unsettled.draftRevision) {
      this.clearAnswerDraft(sessionId, unsettled.stepId);
    }
    this.patchState(sessionId, {
      unsettledAnswer: null,
      ...(state.error?.title === STUDY_ANSWER_UNCERTAIN_NOTICE.title
        ? { error: null, errorStepId: null }
        : {}),
    });
  }

  /**
   * Applies a committed exercise action result. Exercise steps reuse the same durable step
   * projection; local drafts and transient notices stay in ExerciseController.
   */
  applyExerciseResult(
    sessionId: string,
    result: ExerciseResult,
    options: { readonly global?: boolean } = {},
  ): void {
    if (this.disposed) return;
    if (result.session !== undefined) this.options.onSessionSummary?.(result.session);
    const step = result.step;
    if (step === undefined) return;
    const resolvedSessionId = step.sessionId.length > 0 ? step.sessionId : sessionId;
    this.recordStep(resolvedSessionId, step);
    const active = step.phase !== 'completed' && step.phase !== 'skipped';
    const patch: StudyStatePatch = {
      loaded: true,
      detachedActiveStepId: null,
    };
    if (active) {
      patch.activeStep = step;
      patch.empty = null;
    } else {
      patch.activeStep = null;
      this.clearAnswerDraft(resolvedSessionId, step.id);
      const occurrenceId = learningDocumentOfStep(step)?.occurrenceId;
      if (occurrenceId !== undefined) {
        this.clearLearningSelectionsForOccurrence(resolvedSessionId, occurrenceId);
      }
      patch.confirmUncertain = false;
      patch.retryConfirmAvailable = false;
      patch.uncertainStepId = null;
      patch.uncertainOutcome = null;
      patch.uncertainAction = null;
      patch.unsettledAnswer = null;
    }
    this.patchState(resolvedSessionId, patch);
    const globalMatch =
      options.global === true || this.globalActiveSession?.id === resolvedSessionId;
    if (!globalMatch) return;
    if (active) {
      this.globalActiveStep = step;
      this.globalActiveSession =
        result.session ??
        (this.globalActiveSession?.id === resolvedSessionId ? this.globalActiveSession : null);
      this.globalLoaded = true;
      this.globalEmpty = null;
      this.globalError = null;
      return;
    }
    this.globalActiveStep = null;
    this.globalActiveSession = null;
  }

  // -------------------------------------------------------------------------
  // Study actions
  // -------------------------------------------------------------------------

  async start(
    sessionId: string,
    action: StudyStartAction,
    options: {
      readonly conceptId?: string;
      readonly modelId?: string;
      readonly reasoningLevel?: string;
    } = {},
  ): Promise<StudyResult | null> {
    if (this.disposed) return null;
    const backend = this.options.backend();
    if (backend === null || !backend.connected) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: STUDY_NOT_CONNECTED_NOTICE,
          errorStepId: null,
          pending: null,
        });
      });
      return null;
    }
    const state = this.stateFor(sessionId);
    if (state.pending !== null || state.confirmUncertain) return null;
    const startAction: StudyAction = {
      sessionId,
      operationId: this.nextId('operation'),
      kind: 'start',
      action,
      ...(options.conceptId !== undefined ? { conceptId: options.conceptId } : {}),
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      ...(options.reasoningLevel !== undefined ? { reasoningLevel: options.reasoningLevel } : {}),
    };
    const token = (this.startTokens.get(sessionId) ?? 0) + 1;
    this.startTokens.set(sessionId, token);
    const capture = this.capture();
    runInAction(() => {
      this.patchState(sessionId, {
        pending: 'start',
        error: null,
        errorStepId: null,
        notice: null,
        noticeStepId: null,
        empty: null,
      });
    });
    this.beginWrite();
    let result: StudyResult | null = null;
    let failure: unknown = undefined;
    let failed = false;
    try {
      result = await backend.studyAction(startAction);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      this.endWrite();
    }
    if (this.disposed || !this.isCurrent(capture) || this.startTokens.get(sessionId) !== token) {
      if (this.startTokens.get(sessionId) === token) this.clearPending(sessionId, 'start');
      return null;
    }
    if (failed) {
      runInAction(() => {
        const info = classifyFailure(failure);
        const notice = startFailureNotice(info);
        this.patchState(sessionId, {
          pending: null,
          error: notice,
          errorStepId: null,
        });
      });
      if (classifyFailure(failure).code === 'conflict') void this.syncSession(sessionId, true);
      return null;
    }
    if (result === null) return null;
    runInAction(() => {
      this.patchState(sessionId, { pending: null });
      this.applyActionResult(sessionId, result, 'start');
    });
    return result;
  }

  private requireActiveStep(
    sessionId: string,
    stepId: string,
    failureNotice: StudyNotice,
  ): StudyStep | null {
    const state = this.stateFor(sessionId);
    const step =
      state.activeStep?.id === stepId ? state.activeStep : (this.latestSteps.get(stepId) ?? null);
    if (step === null || step.sessionId !== sessionId || !isUnfinishedPhase(step.phase)) {
      runInAction(() => {
        this.patchState(sessionId, { error: failureNotice, errorStepId: stepId });
      });
      return null;
    }
    if (step.readOnly === true) {
      runInAction(() => {
        this.patchState(sessionId, { error: STUDY_STEP_UNAVAILABLE_NOTICE, errorStepId: stepId });
      });
      return null;
    }
    return step;
  }

  private stepActionPrecheck(
    sessionId: string,
    stepId: string,
    notice: StudyNotice,
  ): { readonly step: StudyStep; readonly backend: StudyBackend } | null {
    if (this.disposed) return null;
    const state = this.stateFor(sessionId);
    if (state.pending !== null || state.confirmUncertain) return null;
    const backend = this.options.backend();
    if (backend === null || !backend.connected) {
      runInAction(() => {
        this.patchState(sessionId, { error: STUDY_NOT_CONNECTED_NOTICE, errorStepId: stepId });
      });
      return null;
    }
    const step = this.requireActiveStep(sessionId, stepId, notice);
    if (step === null) return null;
    return { step, backend };
  }

  async begin(sessionId: string, stepId: string): Promise<StudyResult | null> {
    const context = this.stepActionPrecheck(sessionId, stepId, STUDY_STEP_UNAVAILABLE_NOTICE);
    if (context === null) return null;
    if (context.step.phase !== 'explaining' || context.step.mode !== 'recall') {
      runInAction(() => {
        this.patchState(sessionId, {
          error: STUDY_CONFLICT_NOTICE,
          errorStepId: stepId,
        });
      });
      return null;
    }
    const outcome = await this.runStepAction(sessionId, context, 'begin', (step, operationId) => ({
      sessionId,
      operationId,
      kind: 'begin',
      stepId,
      revision: step.revision,
    }));
    return outcome?.result ?? null;
  }

  async reveal(sessionId: string, stepId: string): Promise<StudyResult | null> {
    const context = this.stepActionPrecheck(sessionId, stepId, STUDY_STEP_UNAVAILABLE_NOTICE);
    if (context === null) return null;
    if (context.step.revealed) return { step: context.step };
    const outcome = await this.runStepAction(sessionId, context, 'reveal', (step, operationId) => ({
      sessionId,
      operationId,
      kind: 'reveal',
      stepId,
      revision: step.revision,
    }));
    return outcome?.result ?? null;
  }

  async skip(sessionId: string, stepId: string): Promise<StudyResult | null> {
    const context = this.stepActionPrecheck(sessionId, stepId, STUDY_STEP_UNAVAILABLE_NOTICE);
    if (context === null) return null;
    const outcome = await this.runStepAction(sessionId, context, 'skip', (step, operationId) => ({
      sessionId,
      operationId,
      kind: 'skip',
      stepId,
      revision: step.revision,
    }));
    return outcome?.result ?? null;
  }

  private failAnswer(sessionId: string, stepId: string, notice: StudyNotice): null {
    runInAction(() => {
      this.patchState(sessionId, { error: notice, errorStepId: stepId });
    });
    return null;
  }

  private prepareSelectionAnswer(
    document: LearningDocument,
    text: string,
    options: StudyAnswerOptions,
  ): AnswerPreparation {
    const occurrenceId = document.occurrenceId;
    if (options.selection !== undefined) {
      const derived = learningAnswer(document, options.selection);
      if (derived === undefined) return { ok: false, notice: STUDY_SELECTION_REQUIRED_NOTICE };
      return {
        ok: true,
        value: {
          actionAnswer: '',
          actionSelection: [...options.selection],
          derivedAnswer: derived,
          reviewModelId: options.manualFallback === true ? undefined : options.reviewModelId,
          occurrenceId,
        },
      };
    }
    if (options.manualFallback !== true) {
      return { ok: false, notice: STUDY_SELECTION_REQUIRED_NOTICE };
    }
    if (!document.blocks.some((block) => learningBlockWidgetId(block) !== undefined)) {
      return { ok: false, notice: STUDY_SELECTION_REQUIRED_NOTICE };
    }
    if (text.trim().length === 0) return { ok: false, notice: STUDY_ANSWER_REQUIRED_NOTICE };
    if (text.length > LEARNING_ANSWER_MAX_LENGTH) {
      return { ok: false, notice: STUDY_ANSWER_TOO_LONG_NOTICE };
    }
    return { ok: true, value: { actionAnswer: text, derivedAnswer: text, occurrenceId } };
  }

  private prepareTextAnswer(
    document: LearningDocument,
    response: LearningTextBlock,
    text: string,
    options: StudyAnswerOptions,
  ): AnswerPreparation {
    if (options.selection !== undefined) return { ok: false, notice: STUDY_CONFLICT_NOTICE };
    if (text.trim().length === 0) return { ok: false, notice: STUDY_ANSWER_REQUIRED_NOTICE };
    if (text.length > learningTextLimitOfBlock(response)) {
      return {
        ok: false,
        notice:
          response.kind === 'input' ? STUDY_INPUT_TOO_LONG_NOTICE : STUDY_ANSWER_TOO_LONG_NOTICE,
      };
    }
    return {
      ok: true,
      value: {
        actionAnswer: text,
        derivedAnswer: text,
        reviewModelId: options.manualFallback === true ? undefined : options.reviewModelId,
        occurrenceId: document.occurrenceId,
      },
    };
  }

  private prepareDocumentAnswer(
    step: StudyStep,
    document: LearningDocument,
    response: LearningResponseBlock | undefined,
    text: string,
    options: StudyAnswerOptions,
  ): AnswerPreparation {
    if (step.phase !== 'awaiting_answer' || step.answer !== undefined) {
      return { ok: false, notice: STUDY_CONFLICT_NOTICE };
    }
    if (response === undefined) return { ok: false, notice: STUDY_CONFLICT_NOTICE };
    if (isLearningSelectionBlock(response)) {
      return this.prepareSelectionAnswer(document, text, options);
    }
    return this.prepareTextAnswer(document, response, text, options);
  }

  private prepareLegacyAnswer(
    step: StudyStep,
    text: string,
    options: StudyAnswerOptions,
  ): AnswerPreparation {
    const answerRequired = step.mode === 'recall' || step.phase === 'awaiting_answer';
    if (answerRequired && text.trim().length === 0) {
      return { ok: false, notice: STUDY_ANSWER_REQUIRED_NOTICE };
    }
    if (text.length > STUDY_STEP_ANSWER_MAX_LENGTH) {
      return { ok: false, notice: STUDY_ANSWER_TOO_LONG_NOTICE };
    }
    const allowed =
      step.mode === 'recall'
        ? step.phase === 'awaiting_answer' || step.phase === 'discussing'
        : step.phase === 'awaiting_answer' || step.phase === 'awaiting_assessment';
    if (!allowed) return { ok: false, notice: STUDY_CONFLICT_NOTICE };
    return {
      ok: true,
      value: {
        actionAnswer: text,
        derivedAnswer: text,
        reviewModelId: options.reviewModelId,
      },
    };
  }

  async answer(
    sessionId: string,
    stepId: string,
    text: string,
    options: StudyAnswerOptions = {},
  ): Promise<StudyAnswerOutcome | null> {
    const context = this.stepActionPrecheck(sessionId, stepId, STUDY_STEP_UNAVAILABLE_NOTICE);
    if (context === null) return null;
    const { step } = context;
    const document = learningDocumentOfStep(step);
    const preparation =
      document === undefined
        ? this.prepareLegacyAnswer(step, text, options)
        : this.prepareDocumentAnswer(
            step,
            document,
            learningResponseBlockOfStep(step),
            text,
            options,
          );
    if (!preparation.ok) return this.failAnswer(sessionId, stepId, preparation.notice);
    const prepared = preparation.value;
    const key = this.answerDraftKey(sessionId, stepId);
    const draftRevision = this.answerDraftRevisions.get(key) ?? 0;
    const outcome = await this.runStepAction(
      sessionId,
      context,
      'answer',
      (current, operationId) => ({
        sessionId,
        operationId,
        kind: 'answer',
        stepId,
        revision: current.revision,
        answer: prepared.actionAnswer,
        ...(prepared.actionSelection === undefined ? {} : { selection: prepared.actionSelection }),
        ...(prepared.reviewModelId === undefined ? {} : { reviewModelId: prepared.reviewModelId }),
      }),
    );
    if (outcome === null) {
      const state = this.stateFor(sessionId);
      if (state.error?.title === STUDY_ANSWER_UNCERTAIN_NOTICE.title) {
        runInAction(() => {
          this.patchState(sessionId, {
            unsettledAnswer: {
              stepId,
              revision: step.revision,
              answer: prepared.derivedAnswer,
              draftRevision,
              ...(prepared.occurrenceId === undefined
                ? {}
                : { occurrenceId: prepared.occurrenceId }),
            },
          });
        });
      }
      return null;
    }
    runInAction(() => {
      const currentDraftRevision = this.answerDraftRevisions.get(key) ?? 0;
      const currentDraft = this.answerDrafts.get(key) ?? '';
      if (currentDraft === text && currentDraftRevision === draftRevision) {
        this.clearAnswerDraft(sessionId, stepId);
      }
      if (prepared.occurrenceId !== undefined) {
        this.clearLearningSelectionsForOccurrence(sessionId, prepared.occurrenceId);
      }
      this.patchState(sessionId, { unsettledAnswer: null });
    });
    return outcome;
  }

  private async runStepAction(
    sessionId: string,
    context: { readonly step: StudyStep; readonly backend: StudyBackend },
    kind: 'begin' | 'reveal' | 'skip' | 'answer',
    build: (step: StudyStep, operationId: string) => StudyAction,
  ): Promise<StudyAnswerOutcome | null> {
    const step = context.step;
    const operationId = this.nextId('operation');
    const action = build(step, operationId);
    const token = (this.actionTokens.get(sessionId) ?? 0) + 1;
    this.actionTokens.set(sessionId, token);
    const capture = this.capture();
    runInAction(() => {
      this.patchState(sessionId, {
        pending: kind,
        error: null,
        errorStepId: null,
        notice: null,
        noticeStepId: null,
      });
    });
    this.beginWrite();
    let result: StudyResult | null = null;
    let failure: unknown = undefined;
    let failed = false;
    try {
      result = await context.backend.studyAction(action);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      this.endWrite();
    }
    if (this.disposed || !this.isCurrent(capture) || this.actionTokens.get(sessionId) !== token) {
      if (this.actionTokens.get(sessionId) === token) this.clearPending(sessionId, kind);
      return null;
    }
    if (failed) {
      runInAction(() => {
        const info = classifyFailure(failure);
        let notice: StudyNotice;
        if (kind === 'answer' && info.kind === 'uncertain') {
          notice = STUDY_ANSWER_UNCERTAIN_NOTICE;
        } else if (info.kind === 'uncertain') {
          notice = {
            title: 'Study action failed',
            message: 'The study action could not be confirmed. Check the connection and try again.',
          };
        } else if (info.code === 'conflict' || info.code === 'not_found') {
          notice =
            info.code === 'not_found' ? STUDY_STEP_UNAVAILABLE_NOTICE : STUDY_CONFLICT_NOTICE;
        } else {
          notice = STUDY_CHANGE_REFUSED_NOTICE;
        }
        this.patchState(sessionId, { pending: null, error: notice, errorStepId: step.id });
      });
      const failureInfo = classifyFailure(failure);
      if (failureInfo.kind === 'refusal') {
        void this.syncSession(sessionId, true);
      }
      return null;
    }
    if (result === null) return null;
    runInAction(() => {
      this.patchState(sessionId, { pending: null });
      this.applyActionResult(sessionId, result, kind);
    });
    return { result, operationId };
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- applies each action's state transition
  private applyActionResult(
    sessionId: string,
    result: StudyResult,
    kind: StudyAction['kind'],
  ): void {
    if (result.session !== undefined) this.options.onSessionSummary?.(result.session);
    if (result.step !== undefined) this.recordStep(sessionId, result.step);
    const step = result.step ?? null;
    const state = this.stateFor(sessionId);
    const patch: StudyStatePatch = {
      error: null,
      errorStepId: null,
      notice: null,
      noticeStepId: null,
      pending: null,
    };
    if (result.empty !== undefined) {
      patch.empty = result.empty;
      patch.activeStep = null;
      patch.detachedActiveStepId = null;
    } else if (step !== null) {
      patch.empty = null;
      patch.activeStep = isUnfinishedPhase(step.phase) ? step : null;
      patch.detachedActiveStepId = null;
      if (!isUnfinishedPhase(step.phase)) {
        this.clearAnswerDraft(sessionId, step.id);
        const occurrenceId = learningDocumentOfStep(step)?.occurrenceId;
        if (occurrenceId !== undefined) {
          this.clearLearningSelectionsForOccurrence(sessionId, occurrenceId);
        }
        patch.confirmUncertain = false;
        patch.retryConfirmAvailable = false;
        patch.uncertainStepId = null;
        patch.uncertainOutcome = null;
        patch.uncertainAction = null;
        patch.unsettledAnswer = null;
        if (this.globalActiveStep?.id === step.id || this.globalActiveSession?.id === sessionId) {
          this.globalActiveStep = null;
          this.globalActiveSession = null;
        }
      }
    }
    if (kind === 'start' && step !== null && result.session !== undefined) {
      this.globalActiveStep = isUnfinishedPhase(step.phase) ? step : null;
      this.globalActiveSession = result.session;
      this.globalLoaded = true;
      this.globalEmpty = null;
      this.globalError = null;
    }
    if (kind === 'start' && result.empty !== undefined) {
      patch.error = null;
      patch.errorStepId = null;
    }
    if (state.confirmUncertain && kind !== 'confirm') {
      // Other actions are blocked while a confirmation is unresolved.
      patch.activeStep = state.activeStep;
    }
    this.patchState(sessionId, patch);
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- confirmation retry and refusal paths
  async confirm(
    sessionId: string,
    stepId: string,
    outcome: StudyOutcome,
  ): Promise<StudyResult | null> {
    if (this.disposed) return null;
    const state = this.stateFor(sessionId);
    if (state.pending !== null) return null;
    const backend = this.options.backend();
    if (backend === null || !backend.connected) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: STUDY_NOT_CONNECTED_NOTICE,
          errorStepId: stepId,
        });
      });
      return null;
    }
    if (!isStudyOutcome(outcome)) {
      runInAction(() => {
        this.patchState(sessionId, {
          error: STUDY_ASSESSMENT_REQUIRED_NOTICE,
          errorStepId: stepId,
        });
      });
      return null;
    }
    let action: StudyConfirmRequest;
    if (state.confirmUncertain) {
      const pendingAction = state.uncertainAction;
      if (
        pendingAction === null ||
        pendingAction.stepId !== stepId ||
        !state.retryConfirmAvailable
      ) {
        runInAction(() => {
          this.patchState(sessionId, {
            error: STUDY_CONFIRM_UNCERTAIN_NOTICE,
            errorStepId: stepId,
          });
        });
        return null;
      }
      if (pendingAction.outcome !== outcome) {
        runInAction(() => {
          this.patchState(sessionId, {
            error: STUDY_CONFIRM_REFUSED_NOTICE,
            errorStepId: stepId,
          });
        });
        return null;
      }
      action = pendingAction;
    } else {
      const step = this.requireActiveStep(sessionId, stepId, STUDY_STEP_UNAVAILABLE_NOTICE);
      if (step === null) return null;
      const validation = this.confirmValidation(sessionId, step);
      if (validation !== null) {
        runInAction(() => {
          this.patchState(sessionId, { error: validation, errorStepId: stepId });
        });
        return null;
      }
      action = {
        sessionId,
        operationId: this.nextId('operation'),
        kind: 'confirm',
        stepId,
        revision: step.revision,
        outcome,
      };
    }
    const token = (this.actionTokens.get(sessionId) ?? 0) + 1;
    this.actionTokens.set(sessionId, token);
    const capture = this.capture();
    runInAction(() => {
      this.patchState(sessionId, {
        pending: 'confirm',
        inFlightConfirm: action,
        error: null,
        errorStepId: null,
        notice: null,
        noticeStepId: null,
      });
    });
    this.beginWrite();
    let result: StudyResult | null = null;
    let failure: unknown = undefined;
    let failed = false;
    try {
      result = await backend.studyAction(action);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      this.endWrite();
    }
    if (this.disposed || !this.isCurrent(capture) || this.actionTokens.get(sessionId) !== token) {
      if (this.actionTokens.get(sessionId) === token) this.clearPending(sessionId, 'confirm');
      return null;
    }
    if (failed) {
      runInAction(() => {
        this.patchState(sessionId, { pending: null, inFlightConfirm: null });
        this.handleConfirmFailure(sessionId, action, failure);
      });
      const failureState = this.stateFor(sessionId);
      if (failureState.confirmUncertain) await this.reconcileUncertain(sessionId);
      return null;
    }
    if (result === null) return null;
    runInAction(() => {
      this.patchState(sessionId, { pending: null, inFlightConfirm: null });
      this.applyActionResult(sessionId, result, 'confirm');
    });
    void this.refreshLearning();
    return result;
  }

  private confirmValidation(sessionId: string, step: StudyStep): StudyNotice | null {
    if (this.hasUnsubmittedAnswer(sessionId, step)) return STUDY_STALE_ANSWER_NOTICE;
    if (step.mode === 'recall') {
      if (step.phase !== 'discussing') return STUDY_CONFLICT_NOTICE;
      if (step.answer === undefined || step.answer.trim().length === 0) {
        return STUDY_ANSWER_REQUIRED_NOTICE;
      }
      return null;
    }
    if (step.phase !== 'awaiting_assessment') return STUDY_CONFLICT_NOTICE;
    return null;
  }

  private handleConfirmFailure(
    sessionId: string,
    action: StudyConfirmRequest,
    error: unknown,
  ): void {
    const info = classifyFailure(error);
    if (info.kind === 'refusal') {
      let notice = STUDY_CONFIRM_REFUSED_NOTICE;
      if (info.code === 'not_found') notice = STUDY_STEP_UNAVAILABLE_NOTICE;
      else if (info.code === 'conflict') notice = STUDY_CONFLICT_NOTICE;
      this.patchState(sessionId, {
        error: notice,
        errorStepId: action.stepId,
        confirmUncertain: false,
        retryConfirmAvailable: false,
        uncertainStepId: null,
        uncertainOutcome: null,
        uncertainAction: null,
        inFlightConfirm: null,
      });
      if (info.code === 'conflict' || info.code === 'not_found') {
        void this.syncSession(sessionId, true);
      }
      return;
    }
    this.patchState(sessionId, {
      confirmUncertain: true,
      retryConfirmAvailable: false,
      uncertainStepId: action.stepId,
      uncertainOutcome: action.outcome,
      uncertainAction: action,
      error: STUDY_CONFIRM_UNCERTAIN_NOTICE,
      errorStepId: action.stepId,
    });
  }

  private async reconcileUncertain(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const state = this.stateFor(sessionId);
    if (!state.confirmUncertain || state.pending !== null) return;
    const action = state.uncertainAction;
    const backend = this.options.backend();
    if (action === null || backend === null || !backend.connected) {
      runInAction(() => {
        if (this.stateFor(sessionId).confirmUncertain) {
          this.patchState(sessionId, {
            error: STUDY_CONFIRM_OFFLINE_NOTICE,
            errorStepId: action?.stepId ?? null,
          });
        }
      });
      return;
    }
    const epoch = (this.sessionEpochs.get(sessionId) ?? 0) + 1;
    this.sessionEpochs.set(sessionId, epoch);
    const capture = this.capture();
    let result: StudyResult;
    try {
      result = await backend.getActiveStudyStep({ sessionId });
    } catch {
      if (this.disposed || !this.isCurrent(capture)) return;
      runInAction(() => {
        if (this.stateFor(sessionId).confirmUncertain) {
          this.patchState(sessionId, {
            error: STUDY_CONFIRM_OFFLINE_NOTICE,
            errorStepId: action.stepId,
          });
        }
      });
      return;
    }
    if (this.disposed || !this.isCurrent(capture) || this.sessionEpochs.get(sessionId) !== epoch) {
      return;
    }
    runInAction(() => {
      const current = this.stateFor(sessionId);
      if (!current.confirmUncertain) return;
      if (result.session !== undefined) this.options.onSessionSummary?.(result.session);
      const step = result.step ?? null;
      if (step !== null) this.recordStep(sessionId, step);
      if (step !== null && step.id === action.stepId) {
        if (step.phase === 'completed') {
          this.resolveConfirmed(sessionId, step, false);
          return;
        }
        if (step.revision !== action.revision) {
          // The step changed before this confirmation was recorded: old write is absent.
          this.patchState(sessionId, {
            activeStep: step,
            confirmUncertain: false,
            retryConfirmAvailable: false,
            uncertainStepId: null,
            uncertainOutcome: null,
            uncertainAction: null,
            error: STUDY_CONFLICT_NOTICE,
            errorStepId: action.stepId,
          });
          return;
        }
        // Same active revision: absence of a recorded outcome is established; explicit retry ok.
        this.patchState(sessionId, {
          activeStep: step,
          retryConfirmAvailable: true,
          error: STUDY_CONFIRM_NOT_RECORDED_NOTICE,
          errorStepId: action.stepId,
        });
        return;
      }
      if (step !== null) {
        this.patchState(sessionId, {
          activeStep: isUnfinishedPhase(step.phase) ? step : null,
          confirmUncertain: false,
          retryConfirmAvailable: false,
          uncertainStepId: null,
          uncertainOutcome: null,
          uncertainAction: null,
          error: STUDY_CONFLICT_NOTICE,
          errorStepId: action.stepId,
        });
        return;
      }
      const recorded = this.latestSteps.get(action.stepId);
      if (recorded !== undefined && recorded.phase === 'completed') {
        this.resolveConfirmed(sessionId, recorded, false);
        return;
      }
      // No active step can mean completed, skipped or removed; never infer absence from it.
      // Keep the confirmation frozen until the authoritative transcript projection resolves it.
      this.patchState(sessionId, {
        retryConfirmAvailable: false,
        error: STUDY_CONFIRM_UNCERTAIN_NOTICE,
        errorStepId: action.stepId,
      });
      this.options.onRequestSessionReload?.(sessionId);
    });
  }

  private resolveUncertainFromStep(sessionId: string, step: StudyStep): void {
    const state = this.stateFor(sessionId);
    if (!state.confirmUncertain) return;
    if (state.uncertainStepId !== step.id || step.phase !== 'completed') return;
    this.resolveConfirmed(sessionId, step, false);
  }

  private resolveConfirmed(sessionId: string, step: StudyStep, alreadyKnown: boolean): void {
    const state = this.stateFor(sessionId);
    const matched =
      state.uncertainOutcome === undefined ||
      state.uncertainOutcome === null ||
      state.uncertainOutcome === step.outcome;
    runInAction(() => {
      this.recordStep(sessionId, step);
      this.clearAnswerDraft(sessionId, step.id);
      const occurrenceId = learningDocumentOfStep(step)?.occurrenceId;
      if (occurrenceId !== undefined) {
        this.clearLearningSelectionsForOccurrence(sessionId, occurrenceId);
      }
      this.patchState(sessionId, {
        activeStep: null,
        detachedActiveStepId: null,
        confirmUncertain: false,
        retryConfirmAvailable: false,
        uncertainStepId: null,
        uncertainOutcome: null,
        uncertainAction: null,
        error: null,
        errorStepId: null,
        notice: outcomeNotice(step.outcome ?? 'correct', !matched || alreadyKnown),
        noticeStepId: step.id,
      });
      if (this.globalActiveStep?.id === step.id || this.globalActiveSession?.id === sessionId) {
        this.globalActiveStep = null;
        this.globalActiveSession = null;
      }
    });
    void this.refreshLearning();
  }

  // -------------------------------------------------------------------------
  // Learning refresh and first concept creation
  // -------------------------------------------------------------------------

  refreshLearning(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const learning = this.options.learning();
    if (learning === null) {
      this.refreshError = STUDY_LEARNING_UNAVAILABLE_MESSAGE;
      return Promise.resolve();
    }
    if (this.refreshPromise !== null) return this.refreshPromise;
    const epoch = ++this.refreshEpoch;
    const capture: RefreshCapture = { ...this.capture(), epoch };
    this.refreshing = true;
    this.refreshError = null;
    const promise = this.executeRefresh(learning, capture);
    this.refreshPromise = promise;
    return promise;
  }

  private async executeRefresh(
    learning: StudyLearningBackend,
    capture: RefreshCapture,
  ): Promise<void> {
    try {
      await learning.refresh();
    } catch {
      if (this.disposed || !this.isCurrent(capture) || capture.epoch !== this.refreshEpoch) {
        return;
      }
      runInAction(() => {
        this.refreshing = false;
        this.refreshError = STUDY_REFRESH_FAILED_MESSAGE;
        this.refreshPromise = null;
      });
      return;
    }
    if (this.disposed || !this.isCurrent(capture) || capture.epoch !== this.refreshEpoch) return;
    runInAction(() => {
      this.refreshing = false;
      this.refreshError = null;
      this.refreshPromise = null;
      this.reconcileAfterRefresh(learning);
    });
  }

  private reconcileAfterRefresh(learning: StudyLearningBackend): void {
    if (this.firstConceptSaved || this.firstConceptUncertain) {
      const id = this.firstConceptId;
      const present =
        id !== null &&
        (learning.graph.some((concept) => concept.id === id) ||
          learning.plan.some((item) => item.conceptId === id));
      if (present) {
        this.firstConceptConfirmed = true;
        this.firstConceptSaved = true;
        this.firstConceptUncertain = false;
        this.firstConceptError = null;
        this.resetFirstConceptForm();
        return;
      }
      if (this.firstConceptUncertain) {
        this.firstConceptUncertain = false;
        this.firstConceptError = null;
        return;
      }
      if (this.firstConceptSaved) {
        this.firstConceptConfirmed = false;
      }
    }
    const planHasItems = learning.plan.length > 0;
    if (planHasItems && this.globalEmpty === 'nothing_due') this.globalEmpty = null;
    for (const [sessionId, state] of Array.from(this.states.entries())) {
      if (state.empty === 'nothing_due' && planHasItems) {
        this.states.set(sessionId, { ...state, empty: null });
      }
    }
  }

  updateFirstConceptTitle(value: string): void {
    if (this.disposed) return;
    if (this.firstConceptSaving || this.firstConceptSaved) return;
    this.firstConceptTitle = value;
    this.firstConceptTitleError = null;
    this.firstConceptError = null;
  }

  updateFirstConceptReference(value: string): void {
    if (this.disposed) return;
    if (this.firstConceptSaving || this.firstConceptSaved) return;
    this.firstConceptReference = value;
    this.firstConceptReferenceError = null;
    this.firstConceptError = null;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- validation, stable id and uncertain write
  async saveFirstConcept(): Promise<void> {
    if (this.disposed) return;
    if (this.firstConceptSaving) return;
    if (this.firstConceptSaved) return;
    if (this.firstConceptUncertain) {
      this.firstConceptError = CONCEPT_SAVE_PENDING_CHECK_REASON;
      return;
    }
    const learning = this.options.learning();
    if (learning === null || learning.status !== 'ready') {
      this.firstConceptError = STUDY_LEARNING_UNAVAILABLE_MESSAGE;
      return;
    }
    const title = this.firstConceptTitle.trim();
    const reference = this.firstConceptReference.trim();
    let titleError: string | null = null;
    if (title.length === 0) titleError = CONCEPT_TITLE_REQUIRED_ERROR;
    else if (title.length > LEARNING_CONCEPT_TITLE_MAX_LENGTH) {
      titleError = CONCEPT_TITLE_TOO_LONG_ERROR;
    }
    const referenceError =
      reference.length > LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH
        ? CONCEPT_REFERENCE_TOO_LONG_ERROR
        : null;
    if (titleError !== null || referenceError !== null) {
      this.firstConceptTitleError = titleError;
      this.firstConceptReferenceError = referenceError;
      return;
    }
    if (this.firstConceptId === null) this.firstConceptId = this.nextId('concept');
    const concept: ConceptInput = {
      id: this.firstConceptId,
      title,
      ...(reference.length > 0 ? { description: reference } : {}),
      topic: LEARNING_DEFAULT_TOPIC,
    };
    const capture = this.capture();
    this.firstConceptSaving = true;
    this.firstConceptTitleError = null;
    this.firstConceptReferenceError = null;
    this.firstConceptError = null;
    this.beginWrite();
    let failure: unknown = undefined;
    let failed = false;
    try {
      await learning.createConcept(concept);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      this.endWrite();
    }
    if (this.disposed || !this.isCurrent(capture)) return;
    if (failed) {
      const info = classifyFailure(failure);
      runInAction(() => {
        this.firstConceptSaving = false;
        if (info.kind === 'uncertain') {
          this.firstConceptUncertain = true;
          this.firstConceptError = CONCEPT_SAVE_UNCERTAIN_ERROR;
        } else {
          this.firstConceptError = CONCEPT_SAVE_REFUSED_ERROR;
        }
      });
      if (info.kind === 'uncertain') void this.refreshLearning();
      return;
    }
    runInAction(() => {
      this.firstConceptSaving = false;
      this.firstConceptSaved = true;
      this.firstConceptConfirmed = false;
      this.firstConceptUncertain = false;
      this.firstConceptError = null;
    });
    void this.refreshLearning();
  }

  // -------------------------------------------------------------------------
  // Placement picker state
  // -------------------------------------------------------------------------

  openPlacement(sessionId: string | null): void {
    if (this.disposed) return;
    this.placementOpen = true;
    this.placementSessionId = sessionId;
    this.placementBusyConceptId = null;
    this.placementError = null;
  }

  closePlacement(): void {
    if (this.disposed) return;
    this.placementOpen = false;
    this.placementSessionId = null;
    this.placementBusyConceptId = null;
    this.placementError = null;
  }

  setPlacementBusy(conceptId: string | null): void {
    if (this.disposed) return;
    this.placementBusyConceptId = conceptId;
    if (conceptId !== null) this.placementError = null;
  }

  setPlacementError(error: StudyNotice | null): void {
    if (this.disposed) return;
    this.placementError = error;
  }

  // -------------------------------------------------------------------------
  // Session teardown
  // -------------------------------------------------------------------------

  private clearSessionScopedKeys(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const key of Array.from(this.answerDrafts.keys())) {
      if (key.startsWith(prefix)) this.answerDrafts.delete(key);
    }
    for (const key of Array.from(this.learningSelections.keys())) {
      if (key.startsWith(prefix)) this.learningSelections.delete(key);
    }
    for (const key of Array.from(this.answerDraftRevisions.keys())) {
      if (key.startsWith(prefix)) this.answerDraftRevisions.delete(key);
    }
  }

  clearSession(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (state !== undefined) {
      for (const id of this.sessionStepIds.get(sessionId) ?? EMPTY_STEP_IDS) {
        const stillReferenced = Array.from(this.states.keys()).some(
          (other) => other !== sessionId && this.stateFor(other).activeStep?.id === id,
        );
        if (!stillReferenced) this.latestSteps.delete(id);
      }
      this.states.delete(sessionId);
    }
    this.sessionStepIds.delete(sessionId);
    this.clearSessionScopedKeys(sessionId);
    this.sessionEpochs.delete(sessionId);
    this.actionTokens.delete(sessionId);
    this.startTokens.delete(sessionId);
    if (this.placementSessionId === sessionId) this.closePlacement();
    if (this.globalActiveSession?.id === sessionId) {
      this.globalActiveStep = null;
      this.globalActiveSession = null;
    }
  }

  clearAll(): void {
    if (this.disposed) return;
    this.lifecycle += 1;
    this.clearAllState(this.identity);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifecycle += 1;
    this.globalEpoch += 1;
    this.refreshEpoch += 1;
    if (this.writeDepth > 0) {
      this.writeDepth = 0;
      const learning = this.options.learning();
      if (learning !== null) learning.studyPending = false;
    }
  }

  revive(): void {
    if (this.disposed) {
      this.disposed = false;
      this.writeDepth = 0;
    }
  }
}
