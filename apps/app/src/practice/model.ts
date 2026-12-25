// New file (not derived from Paseo): app-local MobX view model for provider-free practice.

import {
  ATTEMPT_OUTCOMES,
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_DEFAULT_TOPIC,
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
} from '@ophinion/protocol/learning/descriptor';
import type {
  AttemptInput,
  AttemptOutcome,
  ConceptInput,
  LearningConceptView,
  LearningPlanItem,
  MasteryState,
  PlanReason,
} from '@ophinion/protocol/learning/descriptor';
import {
  actionBound,
  computed,
  makeObservable,
  observable,
  observableRef,
  reaction,
  runInAction,
} from 'mobx';
import {
  isUncertainWriteError,
  PENDING_CONNECT_ERROR,
  PENDING_DISCONNECT_ERROR,
  type PracticeConnection,
} from './connection';

export type PracticeSnapshot = 'disconnected' | 'loading' | 'ready' | 'failed';
export type PracticeStage =
  'plan' | 'recall' | 'review' | 'pending' | 'confirmed' | 'refused' | 'uncertain';

export interface PracticePlanItem {
  readonly position: number;
  readonly conceptId: string;
  readonly title: string;
  readonly topic: string;
  readonly reason: PlanReason;
  readonly mastery: MasteryState;
  readonly dueAt: string | null;
  readonly unmetPrerequisites: readonly string[];
  readonly concept: LearningConceptView | null;
}

export const BLANK_TITLE_ERROR = 'Enter a concept title.';
export const TITLE_TOO_LONG_ERROR = `Keep the title to ${LEARNING_CONCEPT_TITLE_MAX_LENGTH} characters or fewer.`;
export const REFERENCE_TOO_LONG_ERROR = `Keep the reference to ${LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_SAVE_FAILED_MESSAGE =
  'The concept could not be saved. Check the details and try again.';
export const BLANK_EXPLANATION_ERROR = 'Write your explanation before saving.';
export const EXPLANATION_TOO_LONG_ERROR = `Keep your explanation to ${LEARNING_SELF_EXPLANATION_MAX_LENGTH} characters or fewer.`;
export const MISSING_OUTCOME_ERROR = 'Choose correct, partial or incorrect before saving.';
export const ELIGIBILITY_CHANGED_ERROR =
  'This concept is no longer available in your plan. Return to the plan to continue.';
export const NOT_READY_ERROR = 'Practice data is not ready. Refresh and try again.';
export const ATTEMPT_REFUSED_MESSAGE =
  'The attempt could not be saved. Check your answer and try again.';
export const UNCERTAIN_ATTEMPT_MESSAGE =
  'The save could not be confirmed. Refresh and check your progress before starting another attempt.';
export const UNCERTAIN_CONCEPT_MESSAGE =
  'The concept save could not be confirmed. Refresh before trying again.';
export const REFRESH_FAILED_MESSAGE = 'Could not refresh practice data. Try again.';
export const CONNECTION_FAILED_MESSAGE =
  'Could not connect to the daemon. Check the address and token, then try again.';

const EMPTY_PLAN: readonly PracticePlanItem[] = Object.freeze([]);
const MAX_ERROR_LENGTH = 300;

let localIdCounter = 0;

function createLocalId(prefix: 'concept' | 'session'): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  localIdCounter += 1;
  const base = `${prefix}-${Date.now().toString(36)}-${localIdCounter.toString(36)}`;
  if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint32Array(4);
    cryptoApi.getRandomValues(bytes);
    return `${base}-${Array.from(bytes, (value) => value.toString(36)).join('')}`;
  }
  return base;
}

function safeErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : '';
  const message = raw.replace(/\s+/g, ' ').trim();
  if (message.length === 0) return fallback;
  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : message;
}

function comparePlanItems(left: LearningPlanItem, right: LearningPlanItem): number {
  if (left.position !== right.position) return left.position - right.position;
  if (left.conceptId === right.conceptId) return 0;
  return left.conceptId < right.conceptId ? -1 : 1;
}

/**
 * View model for the manual practice loop. Graph and plan come from the daemon through
 * `PracticeConnection`; the model only pins recall state, validates input, sends one write per
 * action, and refreshes reads after acceptance. It never disposes the connection.
 */
export class PracticeModel {
  readonly connection: PracticeConnection;

  // Connection form state: endpoint stays for correction, token clears on handoff.
  endpointDraft = '';
  tokenDraft = '';

  // Initial concept form state.
  initialTitle = '';
  initialReference = '';
  creating = false;
  initialAccepted = false;
  initialWriteUncertain = false;
  initialTitleError: string | null = null;
  initialReferenceError: string | null = null;
  initialError: string | null = null;

  // Read snapshot state.
  refreshing = false;
  refreshError: string | null = null;

  // Recall state.
  stage: PracticeStage = 'plan';
  selected: PracticePlanItem | null = null;
  draft = '';
  referenceRevealed = false;
  outcome: AttemptOutcome | null = null;
  saveError: string | null = null;
  draftError: string | null = null;
  outcomeError: string | null = null;
  attemptAccepted = false;

  private readonly loaded = observable.box(false);
  private readonly connectFailure = observable.box<string | null>(null);
  private disposeStatusReaction: (() => void) | null = null;

  private disposed = false;
  private lifecycle = 0;
  private refreshEpoch = 0;
  private refreshPromise: Promise<void> | null = null;
  private initialId: string | null = null;
  private createToken = 0;
  private createPromise: Promise<void> | null = null;
  private practiceSessionId: string | null = null;
  private attemptToken = 0;
  private attemptPromise: Promise<void> | null = null;

  constructor(connection: PracticeConnection) {
    this.connection = connection;
    makeObservable(this, {
      endpointDraft: observableRef,
      tokenDraft: observableRef,
      initialTitle: observableRef,
      initialReference: observableRef,
      creating: observableRef,
      initialAccepted: observableRef,
      initialWriteUncertain: observableRef,
      initialTitleError: observableRef,
      initialReferenceError: observableRef,
      initialError: observableRef,
      refreshing: observableRef,
      refreshError: observableRef,
      stage: observableRef,
      selected: observableRef,
      draft: observableRef,
      referenceRevealed: observableRef,
      outcome: observableRef,
      saveError: observableRef,
      draftError: observableRef,
      outcomeError: observableRef,
      attemptAccepted: observableRef,
      connectionStatus: computed,
      connectionError: computed,
      connecting: computed,
      connectError: computed,
      snapshot: computed,
      snapshotError: computed,
      hasConcepts: computed,
      emptyGraph: computed,
      nothingDue: computed,
      plan: computed,
      nextItem: computed,
      planFresh: computed,
      pending: computed,
      attemptUncertain: computed,
      initialBusy: computed,
      writeInFlight: computed,
      eligibilityChanged: computed,
      reference: computed,
      referenceMissing: computed,
      start: actionBound,
      setEndpointDraft: actionBound,
      setTokenDraft: actionBound,
      connect: actionBound,
      disconnect: actionBound,
      refresh: actionBound,
      retryRefresh: actionBound,
      updateInitialTitle: actionBound,
      updateInitialReference: actionBound,
      resetInitialConcept: actionBound,
      saveInitialConcept: actionBound,
      startRecall: actionBound,
      updateDraft: actionBound,
      revealReference: actionBound,
      setOutcome: actionBound,
      submitAttempt: actionBound,
      backToPlan: actionBound,
      finishSession: actionBound,
      continueToNext: actionBound,
      dispose: actionBound,
    });
  }

  // -------------------------------------------------------------------------
  // Connection view and form actions
  // -------------------------------------------------------------------------

  get connectionStatus(): PracticeConnection['status'] {
    return this.connection.status;
  }

  /** True when learning pages borrow the shell-owned desktop bridge connection. */
  get desktop(): boolean {
    return this.connection.isDesktop === true;
  }

  get connectionError(): string | null {
    return this.connection.error;
  }

  get connecting(): boolean {
    return this.connection.status === 'connecting';
  }

  get connectError(): string | null {
    const failure = this.connectFailure.get();
    if (failure !== null) return failure;
    if (this.connection.status === 'error') {
      return this.connection.error ?? CONNECTION_FAILED_MESSAGE;
    }
    return null;
  }

  setEndpointDraft(value: string): void {
    if (this.disposed) return;
    this.endpointDraft = value;
    this.connectFailure.set(null);
  }

  setTokenDraft(value: string): void {
    if (this.disposed) return;
    this.tokenDraft = value;
    this.connectFailure.set(null);
  }

  connect(): void {
    if (this.disposed) return;
    if (this.writeInFlight) {
      this.connectFailure.set(PENDING_CONNECT_ERROR);
      return;
    }
    if (this.connection.status === 'connecting') return;
    const endpoint = this.endpointDraft.trim();
    const token = this.tokenDraft;
    this.connectFailure.set(null);
    try {
      this.connection.connect(endpoint, token);
    } catch (error) {
      this.connectFailure.set(safeErrorMessage(error, CONNECTION_FAILED_MESSAGE));
      return;
    }
    this.tokenDraft = '';
    this.resetSessionState();
  }

  disconnect(): void {
    if (this.disposed) return;
    if (this.writeInFlight) {
      this.connectFailure.set(PENDING_DISCONNECT_ERROR);
      return;
    }
    this.connectFailure.set(null);
    try {
      this.connection.disconnect();
    } catch (error) {
      this.connectFailure.set(safeErrorMessage(error, CONNECTION_FAILED_MESSAGE));
      return;
    }
    this.tokenDraft = '';
    this.resetSessionState();
  }

  /** Clears session-local recall/confirmation/initial drafts on disconnect or a new connection. */
  private resetSessionState(): void {
    runInAction(() => {
      this.stage = 'plan';
      this.selected = null;
      this.draft = '';
      this.referenceRevealed = false;
      this.outcome = null;
      this.saveError = null;
      this.draftError = null;
      this.outcomeError = null;
      this.attemptAccepted = false;
      this.initialTitle = '';
      this.initialReference = '';
      this.initialTitleError = null;
      this.initialReferenceError = null;
      this.initialError = null;
      this.initialAccepted = false;
      this.initialWriteUncertain = false;
    });
    this.practiceSessionId = null;
    this.initialId = null;
    this.attemptToken += 1;
    this.createToken += 1;
    this.attemptPromise = null;
    this.createPromise = null;
  }

  // -------------------------------------------------------------------------
  // Authoritative snapshot view
  // -------------------------------------------------------------------------

  get snapshot(): PracticeSnapshot {
    const status = this.connection.status;
    if (status === 'disconnected') return 'disconnected';
    if (status === 'error') return 'failed';
    if (status !== 'ready') return 'loading';
    if (!this.loaded.get()) return this.refreshError !== null ? 'failed' : 'loading';
    return 'ready';
  }

  get snapshotError(): string | null {
    const status = this.connection.status;
    if (status === 'error') {
      return this.connection.error ?? CONNECTION_FAILED_MESSAGE;
    }
    if (status === 'ready' && this.refreshError !== null) return this.refreshError;
    return null;
  }

  get hasConcepts(): boolean {
    return this.snapshot === 'ready' && !this.initialBusy && this.connection.graph.length > 0;
  }

  get emptyGraph(): boolean {
    return this.snapshot === 'ready' && (this.initialBusy || this.connection.graph.length === 0);
  }

  get nothingDue(): boolean {
    return (
      this.snapshot === 'ready' &&
      !this.initialBusy &&
      this.connection.graph.length > 0 &&
      this.plan.length === 0
    );
  }

  /** Daemon-ordered plan joined with the graph by concept ID; empty unless the snapshot is ready. */
  get plan(): readonly PracticePlanItem[] {
    if (this.snapshot !== 'ready' || this.initialBusy) return EMPTY_PLAN;
    const { graph, plan } = this.connection;
    if (plan.length === 0) return EMPTY_PLAN;
    const concepts = new Map<string, LearningConceptView>();
    for (const concept of graph) concepts.set(concept.id, concept);
    return [...plan].sort(comparePlanItems).map((item) => ({
      position: item.position,
      conceptId: item.conceptId,
      title: item.title,
      topic: item.topic,
      reason: item.reason,
      mastery: item.mastery,
      dueAt: item.dueAt,
      unmetPrerequisites: item.unmetPrerequisites,
      concept: concepts.get(item.conceptId) ?? null,
    }));
  }

  get nextItem(): PracticePlanItem | null {
    if (!this.planFresh || this.stage === 'pending' || this.stage === 'uncertain') return null;
    return this.plan[0] ?? null;
  }

  /** True when the current snapshot is ready with no refresh in flight or failed refresh. */
  get planFresh(): boolean {
    return (
      this.snapshot === 'ready' &&
      !this.refreshing &&
      this.refreshError === null &&
      !this.initialBusy
    );
  }

  get pending(): boolean {
    return this.stage === 'pending';
  }

  get attemptUncertain(): boolean {
    return this.stage === 'uncertain';
  }

  get initialBusy(): boolean {
    return this.creating || this.initialAccepted || this.initialWriteUncertain;
  }

  get writeInFlight(): boolean {
    return this.pending || this.creating;
  }

  // -------------------------------------------------------------------------
  // Read refresh
  // -------------------------------------------------------------------------

  /** Refreshes graph and plan reads only. Failures are recorded in `refreshError`. */
  refresh(): Promise<void> {
    return this.startRefresh(false);
  }

  retryRefresh(): Promise<void> {
    return this.startRefresh(false);
  }

  private startRefresh(force: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const status = this.connection.status;
    if (status !== 'ready' && status !== 'error') return Promise.resolve();
    if (!force && this.refreshPromise !== null) return this.refreshPromise;
    if (force) this.refreshEpoch += 1;
    const epoch = this.refreshEpoch;
    const promise = this.executeRefresh(epoch);
    this.refreshPromise = promise;
    return promise;
  }

  private async executeRefresh(epoch: number): Promise<void> {
    runInAction(() => {
      this.refreshing = true;
      this.refreshError = null;
    });
    try {
      await this.connection.refresh();
    } catch (error) {
      if (!this.isCurrentEpoch(epoch)) return;
      runInAction(() => {
        this.refreshing = false;
        this.refreshError = safeErrorMessage(error, REFRESH_FAILED_MESSAGE);
      });
      this.refreshPromise = null;
      return;
    }
    if (!this.isCurrentEpoch(epoch)) return;
    runInAction(() => {
      this.refreshing = false;
      this.loaded.set(true);
      this.refreshError = null;
      if (this.initialAccepted) {
        this.clearInitialForm();
      } else if (this.initialWriteUncertain) {
        this.reconcileUncertainConcept();
      }
    });
    this.refreshPromise = null;
  }

  private isCurrentEpoch(epoch: number): boolean {
    return !this.disposed && this.refreshEpoch === epoch;
  }

  private clearInitialForm(): void {
    this.initialAccepted = false;
    this.initialWriteUncertain = false;
    this.initialId = null;
    this.initialTitle = '';
    this.initialReference = '';
    this.initialTitleError = null;
    this.initialReferenceError = null;
    this.initialError = null;
  }

  private reconcileUncertainConcept(): void {
    const id = this.initialId;
    const present =
      id !== null &&
      (this.connection.graph.some((concept) => concept.id === id) ||
        this.connection.plan.some((item) => item.conceptId === id));
    if (present) {
      this.clearInitialForm();
      return;
    }
    this.initialWriteUncertain = false;
    this.initialError = null;
  }

  private handleConnectionStatus(status: PracticeConnection['status']): void {
    if (this.disposed) return;
    runInAction(() => {
      this.refreshEpoch += 1;
      this.loaded.set(false);
      this.refreshing = false;
      this.refreshError = null;
      this.connectFailure.set(null);
    });
    this.refreshPromise = null;
    if ((status === 'connecting' || status === 'disconnected') && !this.writeInFlight) {
      this.resetSessionState();
    }
    if (status === 'ready') {
      void this.startRefresh(false);
    }
  }

  // -------------------------------------------------------------------------
  // Initial concept creation
  // -------------------------------------------------------------------------

  updateInitialTitle(value: string): void {
    if (this.disposed) return;
    if (this.initialBusy) return;
    this.initialTitle = value;
    this.initialTitleError = null;
    this.initialError = null;
  }

  updateInitialReference(value: string): void {
    if (this.disposed) return;
    if (this.initialBusy) return;
    this.initialReference = value;
    this.initialReferenceError = null;
    this.initialError = null;
  }

  resetInitialConcept(): void {
    if (this.disposed) return;
    if (this.initialBusy) return;
    this.initialTitle = '';
    this.initialReference = '';
    this.initialTitleError = null;
    this.initialReferenceError = null;
    this.initialError = null;
    this.initialId = null;
  }

  /** Saves the initial concept once; a refused save keeps values and the stable concept ID. */
  saveInitialConcept(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.creating) return this.createPromise ?? Promise.resolve();
    if (this.initialAccepted || this.initialWriteUncertain) return Promise.resolve();
    const title = this.initialTitle.trim();
    const reference = this.initialReference.trim();
    let titleError: string | null = null;
    if (title.length === 0) titleError = BLANK_TITLE_ERROR;
    else if (title.length > LEARNING_CONCEPT_TITLE_MAX_LENGTH) titleError = TITLE_TOO_LONG_ERROR;
    const referenceError =
      reference.length > LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH ? REFERENCE_TOO_LONG_ERROR : null;
    if (titleError !== null || referenceError !== null) {
      runInAction(() => {
        this.initialTitleError = titleError;
        this.initialReferenceError = referenceError;
      });
      return Promise.resolve();
    }
    if (this.initialId === null) this.initialId = createLocalId('concept');
    const concept: ConceptInput = {
      id: this.initialId,
      title,
      ...(reference.length > 0 ? { description: reference } : {}),
      topic: LEARNING_DEFAULT_TOPIC,
    };
    const token = ++this.createToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      this.creating = true;
      this.initialAccepted = false;
      this.initialTitleError = null;
      this.initialReferenceError = null;
      this.initialError = null;
    });
    const promise = this.performCreate(concept, token, lifecycle);
    this.createPromise = promise;
    return promise;
  }

  private async performCreate(
    concept: ConceptInput,
    token: number,
    lifecycle: number,
  ): Promise<void> {
    try {
      await this.connection.createConcept(concept);
    } catch (error) {
      if (this.disposed || lifecycle !== this.lifecycle || token !== this.createToken) return;
      if (isUncertainWriteError(error)) {
        runInAction(() => {
          this.creating = false;
          this.initialAccepted = false;
          this.initialWriteUncertain = true;
          this.initialError = safeErrorMessage(error, UNCERTAIN_CONCEPT_MESSAGE);
        });
        await this.startRefresh(true);
        if (this.createToken === token) this.createPromise = null;
        return;
      }
      runInAction(() => {
        this.creating = false;
        this.initialAccepted = false;
        this.initialWriteUncertain = false;
        this.initialError = safeErrorMessage(error, CONCEPT_SAVE_FAILED_MESSAGE);
      });
      if (this.createToken === token) this.createPromise = null;
      return;
    }
    if (this.disposed || lifecycle !== this.lifecycle || token !== this.createToken) return;
    runInAction(() => {
      this.creating = false;
      this.initialAccepted = true;
      this.initialWriteUncertain = false;
    });
    await this.startRefresh(true);
    if (this.createToken === token) this.createPromise = null;
  }

  // -------------------------------------------------------------------------
  // Recall session
  // -------------------------------------------------------------------------

  /** Pins a plan item for recall. Available from the plan and from a confirmed result. */
  startRecall(conceptId: string): boolean {
    if (this.disposed) return false;
    if (this.stage !== 'plan' && this.stage !== 'confirmed') return false;
    if (!this.planFresh) return false;
    const item = this.plan.find((entry) => entry.conceptId === conceptId);
    if (item === undefined) return false;
    runInAction(() => {
      this.selected = item;
      this.stage = 'recall';
      this.draft = '';
      this.referenceRevealed = false;
      this.outcome = null;
      this.saveError = null;
      this.draftError = null;
      this.outcomeError = null;
      this.attemptAccepted = false;
    });
    return true;
  }

  get eligibilityChanged(): boolean {
    if (this.selected === null) return false;
    if (this.stage !== 'recall' && this.stage !== 'review' && this.stage !== 'refused') {
      return false;
    }
    if (!this.planFresh) return false;
    const conceptId = this.selected.conceptId;
    return !this.plan.some((item) => item.conceptId === conceptId);
  }

  get reference(): string | null {
    const description = this.selected?.concept?.description;
    if (typeof description !== 'string') return null;
    const trimmed = description.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  get referenceMissing(): boolean {
    return this.selected !== null && this.reference === null;
  }

  updateDraft(text: string): void {
    if (this.disposed) return;
    if (this.stage !== 'recall' && this.stage !== 'review' && this.stage !== 'refused') return;
    runInAction(() => {
      this.draft = text;
      this.draftError = null;
      this.saveError = null;
      if (this.stage === 'refused') {
        this.stage = this.referenceRevealed ? 'review' : 'recall';
      }
    });
  }

  revealReference(): void {
    if (this.disposed) return;
    if (this.stage !== 'recall' && this.stage !== 'review' && this.stage !== 'refused') return;
    if (this.selected === null) return;
    runInAction(() => {
      this.referenceRevealed = true;
      if (this.stage === 'recall') this.stage = 'review';
    });
  }

  setOutcome(outcome: AttemptOutcome): void {
    if (this.disposed) return;
    if (!(ATTEMPT_OUTCOMES as readonly string[]).includes(outcome)) return;
    if (this.stage !== 'recall' && this.stage !== 'review' && this.stage !== 'refused') return;
    runInAction(() => {
      this.outcome = outcome;
      this.outcomeError = null;
      this.saveError = null;
      if (this.stage === 'refused') {
        this.stage = this.referenceRevealed ? 'review' : 'recall';
      }
    });
  }

  /**
   * Submits one recall attempt. Duplicate calls while pending return the same promise;
   * changed eligibility or field errors never start a write.
   */
  submitAttempt(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.stage === 'pending') return this.attemptPromise ?? Promise.resolve();
    if (this.stage !== 'recall' && this.stage !== 'review' && this.stage !== 'refused') {
      return Promise.resolve();
    }
    if (this.selected === null) return Promise.resolve();

    const draft = this.draft;
    let draftError: string | null = null;
    if (draft.trim().length === 0) draftError = BLANK_EXPLANATION_ERROR;
    else if (draft.length > LEARNING_SELF_EXPLANATION_MAX_LENGTH) {
      draftError = EXPLANATION_TOO_LONG_ERROR;
    }
    const outcome = this.outcome;
    const outcomeError = outcome === null ? MISSING_OUTCOME_ERROR : null;
    if (draftError !== null || outcomeError !== null) {
      runInAction(() => {
        this.draftError = draftError;
        this.outcomeError = outcomeError;
      });
      return Promise.resolve();
    }
    if (this.eligibilityChanged) {
      runInAction(() => {
        this.saveError = ELIGIBILITY_CHANGED_ERROR;
      });
      return Promise.resolve();
    }
    if (!this.planFresh) {
      runInAction(() => {
        this.saveError = NOT_READY_ERROR;
      });
      return Promise.resolve();
    }
    if (outcome === null) return Promise.resolve();

    if (this.practiceSessionId === null) {
      this.practiceSessionId = createLocalId('session');
    }
    const attempt: AttemptInput = {
      conceptId: this.selected.conceptId,
      mode: 'recall',
      outcome,
      sessionId: this.practiceSessionId,
      selfExplanation: draft,
    };
    const token = ++this.attemptToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      this.draftError = null;
      this.outcomeError = null;
      this.saveError = null;
      this.stage = 'pending';
      this.attemptAccepted = false;
    });
    const promise = this.performAttempt(attempt, token, lifecycle);
    this.attemptPromise = promise;
    return promise;
  }

  private async performAttempt(
    attempt: AttemptInput,
    token: number,
    lifecycle: number,
  ): Promise<void> {
    try {
      await this.connection.recordAttempt(attempt);
    } catch (error) {
      if (this.disposed || lifecycle !== this.lifecycle || token !== this.attemptToken) return;
      if (isUncertainWriteError(error)) {
        runInAction(() => {
          if (this.stage === 'pending') {
            this.stage = 'uncertain';
            this.attemptAccepted = false;
            this.saveError = safeErrorMessage(error, UNCERTAIN_ATTEMPT_MESSAGE);
          }
        });
        await this.startRefresh(true);
        if (this.attemptToken === token) this.attemptPromise = null;
        return;
      }
      runInAction(() => {
        if (this.stage === 'pending') {
          this.stage = 'refused';
          this.attemptAccepted = false;
          this.saveError = safeErrorMessage(error, ATTEMPT_REFUSED_MESSAGE);
        }
      });
      if (this.attemptToken === token) this.attemptPromise = null;
      return;
    }
    if (this.disposed || lifecycle !== this.lifecycle || token !== this.attemptToken) return;
    runInAction(() => {
      if (this.stage === 'pending') {
        this.stage = 'confirmed';
        this.attemptAccepted = true;
      }
    });
    await this.startRefresh(true);
    if (this.attemptToken === token) this.attemptPromise = null;
  }

  /** Continues with the refreshed recommendation; false when none is available yet. */
  continueToNext(): boolean {
    if (this.disposed) return false;
    if (this.stage !== 'confirmed') return false;
    const next = this.nextItem;
    if (next === null) return false;
    return this.startRecall(next.conceptId);
  }

  /** Returns to the plan without submitting. Pending submissions must resolve first. */
  backToPlan(): void {
    if (this.disposed) return;
    if (this.stage === 'pending' || this.stage === 'plan') return;
    if (this.stage === 'uncertain' && !this.planFresh) return;
    runInAction(() => {
      this.stage = 'plan';
      this.selected = null;
      this.draft = '';
      this.referenceRevealed = false;
      this.outcome = null;
      this.saveError = null;
      this.draftError = null;
      this.outcomeError = null;
      this.attemptAccepted = false;
    });
  }

  /** Ends the practice session and returns to the plan; allowed even if the item stays due. */
  finishSession(): void {
    if (this.disposed) return;
    if (this.stage === 'pending') return;
    if (this.stage === 'uncertain' && !this.planFresh) return;
    this.practiceSessionId = null;
    this.backToPlan();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Arms connection status handling (called from the provider effect, not the constructor).
   * An already-ready connection is refreshed once; later refreshes follow status transitions.
   */
  start(): void {
    const wasDisposed = this.disposed;
    this.disposed = false;
    if (this.disposeStatusReaction !== null) return;
    this.lifecycle += 1;
    if (wasDisposed) {
      runInAction(() => {
        if (this.creating) {
          this.creating = false;
          this.initialWriteUncertain = true;
          this.initialError = UNCERTAIN_CONCEPT_MESSAGE;
        }
        if (this.stage === 'pending') {
          this.stage = 'uncertain';
          this.attemptAccepted = false;
          this.saveError = UNCERTAIN_ATTEMPT_MESSAGE;
        }
      });
    }
    this.disposeStatusReaction = reaction(
      () => this.connection.status,
      (status) => {
        this.handleConnectionStatus(status);
      },
    );
    if (this.connection.status === 'ready') {
      this.handleConnectionStatus('ready');
    }
  }

  /** Releases the model's reaction and pending credentials; the connection owner disposes it. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifecycle += 1;
    this.refreshEpoch += 1;
    this.refreshPromise = null;
    this.tokenDraft = '';
    this.disposeStatusReaction?.();
    this.disposeStatusReaction = null;
  }
}
