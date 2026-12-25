// New file (not derived from Paseo): app-local MobX view model for provider-free placement.

import {
  ATTEMPT_OUTCOMES,
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
} from '@ophinion/protocol/learning/descriptor';
import type {
  AttemptInput,
  AttemptOutcome,
  LearningConceptView,
  LearningPlanItem,
  MasterySource,
  MasteryState,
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
  PracticeWriteError,
  type PracticeConnection,
} from '../practice/connection';

export type PlacementSnapshot = 'disconnected' | 'loading' | 'ready' | 'failed';
export type PlacementStage =
  'list' | 'diagnose' | 'pending' | 'confirmed' | 'refused' | 'uncertain';

export interface PlacementConcept {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly reference: string | null;
  readonly mastery: MasteryState;
  readonly masterySource: MasterySource | null;
  readonly needsReexplanation: boolean;
  readonly attemptCount: number;
  readonly lastAttemptAt: string | null;
  readonly lastOutcome: AttemptOutcome | null;
  readonly unlocked: boolean;
}

export interface PlacementConceptGroup {
  readonly topic: string;
  readonly concepts: readonly PlacementConcept[];
}

export const EXPLANATION_TOO_LONG_ERROR = `Keep your explanation to ${LEARNING_SELF_EXPLANATION_MAX_LENGTH} characters or fewer.`;
export const MISSING_ASSESSMENT_ERROR = 'Choose correct, partial or incorrect before saving.';
export const CONCEPT_UNAVAILABLE_ERROR =
  'This concept is no longer in your graph. Your draft is kept. Return to concepts to choose an available concept.';
export const NOT_READY_ERROR = 'Placement data is not ready. Refresh and try again.';
export const PLACEMENT_REFUSED_MESSAGE =
  'The placement could not be saved. Check your selection and try again.';
export const UNCERTAIN_PLACEMENT_MESSAGE =
  'The save could not be confirmed. Refresh and check your progress before trying again.';
export const UNCERTAIN_NOT_RECORDED_MESSAGE =
  'The placement was not recorded. Progress was refreshed and you can save it again.';
export const REFRESH_FAILED_MESSAGE = 'Could not refresh placement data. Try again.';
export const CONNECTION_FAILED_MESSAGE =
  'Could not connect to the daemon. Check the address and token, then try again.';

const EMPTY_CONCEPTS: readonly PlacementConcept[] = Object.freeze([]);
const EMPTY_GROUPS: readonly PlacementConceptGroup[] = Object.freeze([]);
const EMPTY_PLAN: readonly LearningPlanItem[] = Object.freeze([]);
const MAX_ERROR_LENGTH = 300;

interface AttemptBaseline {
  readonly attemptCount: number;
  readonly lastAttemptAt: string | null;
}

let localIdCounter = 0;

function createPlacementSessionId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return `placement-${cryptoApi.randomUUID()}`;
  }
  localIdCounter += 1;
  const base = `placement-${Date.now().toString(36)}-${localIdCounter.toString(36)}`;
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

function mapPlacementWriteError(error: unknown, fallback: string): string {
  if (error instanceof PracticeWriteError) {
    if (error.domainCode === 'learning.concept_missing') return CONCEPT_UNAVAILABLE_ERROR;
    if (error.domainCode === 'learning.invalid_input') return fallback;
    return safeErrorMessage(error, fallback);
  }
  return fallback;
}

function toPlacementConcept(concept: LearningConceptView): PlacementConcept {
  const description = typeof concept.description === 'string' ? concept.description.trim() : '';
  return {
    id: concept.id,
    title: concept.title,
    topic: concept.topic,
    reference: description.length > 0 ? description : null,
    mastery: concept.mastery,
    masterySource: concept.masterySource,
    needsReexplanation: concept.needsReexplanation,
    attemptCount: concept.attemptCount,
    lastAttemptAt: concept.lastAttemptAt,
    lastOutcome: concept.lastOutcome,
    unlocked: concept.unlocked,
  };
}

function compareConcepts(left: PlacementConcept, right: PlacementConcept): number {
  if (left.title !== right.title) return left.title < right.title ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/**
 * View model for diagnostic placement over the shared learning connection. The model only pins a
 * concept, validates optional explanation and required self-assessment, sends at most one
 * diagnostic attempt per explicit submission, and refreshes authoritative reads after writes.
 * It never owns or disposes the shared connection.
 */
export class PlacementModel {
  readonly connection: PracticeConnection;

  // Connection form state: endpoint stays for correction, token clears on handoff.
  endpointDraft = '';
  tokenDraft = '';

  // Read snapshot state.
  refreshing = false;
  refreshError: string | null = null;

  // Diagnostic state.
  stage: PlacementStage = 'list';
  selected: PlacementConcept | null = null;
  draft = '';
  referenceRevealed = false;
  outcome: AttemptOutcome | null = null;
  saveError: string | null = null;
  draftError: string | null = null;
  outcomeError: string | null = null;
  attemptAccepted = false;
  uncertainReconciled = false;

  private readonly loaded = observable.box(false);
  private readonly connectFailure = observable.box<string | null>(null);
  private disposeStatusReaction: (() => void) | null = null;

  private disposed = false;
  private lifecycle = 0;
  private refreshEpoch = 0;
  private refreshPromise: Promise<void> | null = null;
  private placementSessionId: string | null = null;
  private attemptToken = 0;
  private attemptPromise: Promise<void> | null = null;
  private baseline: AttemptBaseline | null = null;

  constructor(connection: PracticeConnection) {
    this.connection = connection;
    makeObservable(this, {
      endpointDraft: observableRef,
      tokenDraft: observableRef,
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
      uncertainReconciled: observableRef,
      connectionStatus: computed,
      connectionError: computed,
      connecting: computed,
      connectError: computed,
      snapshot: computed,
      snapshotError: computed,
      hasConcepts: computed,
      emptyGraph: computed,
      graphFresh: computed,
      concepts: computed,
      conceptGroups: computed,
      plan: computed,
      reference: computed,
      referenceMissing: computed,
      currentConcept: computed,
      eligibilityChanged: computed,
      pending: computed,
      attemptUncertain: computed,
      writeInFlight: computed,
      busy: computed,
      start: actionBound,
      setEndpointDraft: actionBound,
      setTokenDraft: actionBound,
      connect: actionBound,
      disconnect: actionBound,
      refresh: actionBound,
      retryRefresh: actionBound,
      selectConcept: actionBound,
      updateDraft: actionBound,
      revealReference: actionBound,
      setOutcome: actionBound,
      submitAttempt: actionBound,
      diagnoseAnother: actionBound,
      backToConcepts: actionBound,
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
    if (this.writeInFlight || this.connection.status === 'connecting') return;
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
    if (!this.busy) this.resetSessionState();
  }

  disconnect(): void {
    if (this.disposed || this.writeInFlight) return;
    this.connectFailure.set(null);
    try {
      this.connection.disconnect();
    } catch (error) {
      this.connectFailure.set(safeErrorMessage(error, CONNECTION_FAILED_MESSAGE));
      return;
    }
    this.tokenDraft = '';
    if (!this.busy) this.resetSessionState();
  }

  /** Clears session-local diagnostic drafts on disconnect or a replacement connection. */
  private resetSessionState(): void {
    runInAction(() => {
      this.stage = 'list';
      this.selected = null;
      this.draft = '';
      this.referenceRevealed = false;
      this.outcome = null;
      this.saveError = null;
      this.draftError = null;
      this.outcomeError = null;
      this.attemptAccepted = false;
      this.uncertainReconciled = false;
      this.tokenDraft = '';
    });
    this.placementSessionId = null;
    this.attemptToken += 1;
    this.attemptPromise = null;
    this.baseline = null;
  }

  // -------------------------------------------------------------------------
  // Authoritative snapshot view
  // -------------------------------------------------------------------------

  get snapshot(): PlacementSnapshot {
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
    return this.snapshot === 'ready' && this.connection.graph.length > 0;
  }

  get emptyGraph(): boolean {
    return this.snapshot === 'ready' && this.connection.graph.length === 0;
  }

  /** True when the confirmed graph is fresh enough to select concepts and submit placement. */
  get graphFresh(): boolean {
    return this.snapshot === 'ready' && !this.refreshing && this.refreshError === null;
  }

  get concepts(): readonly PlacementConcept[] {
    if (this.snapshot !== 'ready') return EMPTY_CONCEPTS;
    return this.connection.graph.map(toPlacementConcept).sort(compareConcepts);
  }

  /** Confirmed concepts grouped by topic with mastery; empty until the snapshot is ready. */
  get conceptGroups(): readonly PlacementConceptGroup[] {
    const concepts = this.concepts;
    if (concepts.length === 0) return EMPTY_GROUPS;
    const byTopic = new Map<string, PlacementConcept[]>();
    for (const concept of concepts) {
      const bucket = byTopic.get(concept.topic);
      if (bucket === undefined) byTopic.set(concept.topic, [concept]);
      else bucket.push(concept);
    }
    return [...byTopic.entries()]
      .sort(([left], [right]) => {
        if (left === right) return 0;
        return left < right ? -1 : 1;
      })
      .map(([topic, group]) =>
        Object.freeze({ topic, concepts: Object.freeze([...group].sort(compareConcepts)) }),
      );
  }

  /** Confirmed plan from the shared connection; exposed for progress checks, not selection. */
  get plan(): readonly LearningPlanItem[] {
    if (this.snapshot !== 'ready') return EMPTY_PLAN;
    return this.connection.plan;
  }

  get reference(): string | null {
    return this.selected?.reference ?? null;
  }

  get referenceMissing(): boolean {
    return this.selected !== null && this.reference === null;
  }

  /** Latest confirmed graph state for the pinned concept, including refreshed mastery. */
  get currentConcept(): PlacementConcept | null {
    const pinned = this.selected;
    if (pinned === null || this.snapshot !== 'ready') return null;
    const live = this.connection.graph.find((concept) => concept.id === pinned.id);
    return live === undefined ? null : toPlacementConcept(live);
  }

  get eligibilityChanged(): boolean {
    if (this.selected === null) return false;
    if (this.stage !== 'diagnose' && this.stage !== 'refused' && this.stage !== 'uncertain') {
      return false;
    }
    if (!this.graphFresh) return false;
    const id = this.selected.id;
    return !this.connection.graph.some((concept) => concept.id === id);
  }

  get pending(): boolean {
    return this.stage === 'pending';
  }

  get attemptUncertain(): boolean {
    return this.stage === 'uncertain';
  }

  get writeInFlight(): boolean {
    return this.pending;
  }

  /** True while a write is pending or an unacknowledged attempt still needs reconciliation. */
  get busy(): boolean {
    return this.writeInFlight || this.attemptUncertain;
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
      if (this.saveError === NOT_READY_ERROR) this.saveError = null;
      this.reconcileUnavailableRefusal();
      if (this.stage === 'uncertain') this.reconcileUncertainAttempt();
    });
    this.refreshPromise = null;
  }

  private isCurrentEpoch(epoch: number): boolean {
    return !this.disposed && this.refreshEpoch === epoch;
  }

  /** Clears a stale missing-concept refusal when the refreshed graph still contains the pin. */
  private reconcileUnavailableRefusal(): void {
    if (this.saveError !== CONCEPT_UNAVAILABLE_ERROR) return;
    const pinned = this.selected;
    if (pinned === null) return;
    if (!this.connection.graph.some((concept) => concept.id === pinned.id)) return;
    this.saveError = null;
    if (this.stage === 'refused') this.stage = 'diagnose';
  }

  /**
   * Resolves an unacknowledged attempt from refreshed authoritative state. A recorded attempt
   * becomes confirmed; a definitively absent attempt allows an explicit retry; a disappeared
   * concept keeps the draft and offers return without replacement.
   */
  private reconcileUncertainAttempt(): void {
    if (this.stage !== 'uncertain') return;
    const pinned = this.selected;
    const baseline = this.baseline;
    if (pinned === null) return;
    const live = this.connection.graph.find((concept) => concept.id === pinned.id);
    if (live === undefined) {
      this.uncertainReconciled = false;
      return;
    }
    if (baseline === null || this.outcome === null) {
      this.uncertainReconciled = false;
      return;
    }
    if (live.attemptCount > baseline.attemptCount) {
      if (live.lastOutcome === this.outcome) {
        this.stage = 'confirmed';
        this.attemptAccepted = true;
        this.uncertainReconciled = false;
        this.saveError = null;
        return;
      }
      // Another attempt changed the evidence after our baseline; keep conservative and let the
      // learner return to concepts rather than risk a duplicate submission.
      this.uncertainReconciled = false;
      return;
    }
    this.uncertainReconciled = true;
    this.saveError = UNCERTAIN_NOT_RECORDED_MESSAGE;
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
    if ((status === 'connecting' || status === 'disconnected') && !this.busy) {
      this.resetSessionState();
    }
    if (status === 'ready') {
      void this.startRefresh(false);
    }
  }

  // -------------------------------------------------------------------------
  // Diagnostic flow
  // -------------------------------------------------------------------------

  /** Pins a confirmed concept for diagnosis without recording any attempt. */
  selectConcept(conceptId: string): boolean {
    if (this.disposed) return false;
    if (this.stage !== 'list') return false;
    if (!this.graphFresh) return false;
    const concept = this.connection.graph.find((entry) => entry.id === conceptId);
    if (concept === undefined) return false;
    runInAction(() => {
      this.selected = toPlacementConcept(concept);
      this.stage = 'diagnose';
      this.draft = '';
      this.referenceRevealed = false;
      this.outcome = null;
      this.saveError = null;
      this.draftError = null;
      this.outcomeError = null;
      this.attemptAccepted = false;
      this.uncertainReconciled = false;
    });
    this.placementSessionId = null;
    this.baseline = null;
    this.attemptToken += 1;
    this.attemptPromise = null;
    return true;
  }

  updateDraft(text: string): void {
    if (this.disposed) return;
    if (this.stage !== 'diagnose' && this.stage !== 'refused') return;
    runInAction(() => {
      this.draft = text;
      this.draftError = null;
      this.saveError = null;
      if (this.stage === 'refused') this.stage = 'diagnose';
    });
  }

  /** Reveals the pinned reference while keeping the explanation editable; records nothing. */
  revealReference(): void {
    if (this.disposed) return;
    if (this.stage !== 'diagnose' && this.stage !== 'refused') return;
    if (this.selected === null || this.referenceRevealed) return;
    runInAction(() => {
      this.referenceRevealed = true;
      this.saveError = null;
      if (this.stage === 'refused') this.stage = 'diagnose';
    });
  }

  setOutcome(outcome: AttemptOutcome): void {
    if (this.disposed) return;
    if (!(ATTEMPT_OUTCOMES as readonly string[]).includes(outcome)) return;
    if (this.stage !== 'diagnose' && this.stage !== 'refused') return;
    runInAction(() => {
      this.outcome = outcome;
      this.outcomeError = null;
      this.saveError = null;
      if (this.stage === 'refused') this.stage = 'diagnose';
    });
  }

  private canSubmitFromCurrentStage(): boolean {
    if (this.stage === 'uncertain') return this.graphFresh && this.uncertainReconciled;
    return this.stage === 'diagnose' || this.stage === 'refused';
  }

  private validateAttemptInput(): {
    readonly draft: string;
    readonly outcome: AttemptOutcome;
  } | null {
    const draft = this.draft;
    const draftError =
      draft.length > LEARNING_SELF_EXPLANATION_MAX_LENGTH ? EXPLANATION_TOO_LONG_ERROR : null;
    const outcome = this.outcome;
    const outcomeError = outcome === null ? MISSING_ASSESSMENT_ERROR : null;
    if (draftError !== null || outcomeError !== null) {
      runInAction(() => {
        this.draftError = draftError;
        this.outcomeError = outcomeError;
      });
      return null;
    }
    if (outcome === null) return null;
    return { draft, outcome };
  }

  private prepareAttempt(
    conceptId: string,
    draft: string,
    outcome: AttemptOutcome,
  ): AttemptInput | null {
    if (!this.graphFresh) {
      runInAction(() => {
        this.saveError = NOT_READY_ERROR;
      });
      return null;
    }
    const live = this.connection.graph.find((entry) => entry.id === conceptId);
    if (live === undefined || this.eligibilityChanged) {
      runInAction(() => {
        this.saveError = CONCEPT_UNAVAILABLE_ERROR;
      });
      return null;
    }
    this.baseline = { attemptCount: live.attemptCount, lastAttemptAt: live.lastAttemptAt };
    if (this.placementSessionId === null) {
      this.placementSessionId = createPlacementSessionId();
    }
    const trimmedDraft = draft.trim();
    return {
      conceptId,
      mode: 'diagnostic',
      outcome,
      sessionId: this.placementSessionId,
      ...(trimmedDraft.length > 0 ? { selfExplanation: draft } : {}),
    };
  }

  /**
   * Submits one diagnostic attempt for the pinned concept. Duplicate calls while pending return
   * the same promise; missing assessment, a stale snapshot or a removed concept never write.
   */
  submitAttempt(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.stage === 'pending') return this.attemptPromise ?? Promise.resolve();
    if (!this.canSubmitFromCurrentStage()) return Promise.resolve();
    if (this.selected === null) return Promise.resolve();
    const input = this.validateAttemptInput();
    if (input === null) return Promise.resolve();
    const attempt = this.prepareAttempt(this.selected.id, input.draft, input.outcome);
    if (attempt === null) return Promise.resolve();
    const token = ++this.attemptToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      this.draftError = null;
      this.outcomeError = null;
      this.saveError = null;
      this.stage = 'pending';
      this.attemptAccepted = false;
      this.uncertainReconciled = false;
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
      await this.handleAttemptFailure(error, token, lifecycle);
      return;
    }
    if (this.disposed || lifecycle !== this.lifecycle || token !== this.attemptToken) return;
    runInAction(() => {
      if (this.stage === 'pending') {
        this.stage = 'confirmed';
        this.attemptAccepted = true;
        this.uncertainReconciled = false;
      }
    });
    await this.startRefresh(true);
    if (this.attemptToken === token) this.attemptPromise = null;
  }

  private async handleAttemptFailure(
    error: unknown,
    token: number,
    lifecycle: number,
  ): Promise<void> {
    if (this.disposed || lifecycle !== this.lifecycle || token !== this.attemptToken) return;
    if (isUncertainWriteError(error)) {
      this.failPendingAttempt(safeErrorMessage(error, UNCERTAIN_PLACEMENT_MESSAGE), 'uncertain');
      await this.startRefresh(true);
    } else if (
      error instanceof PracticeWriteError &&
      error.domainCode === 'learning.concept_missing'
    ) {
      this.failPendingAttempt(CONCEPT_UNAVAILABLE_ERROR, 'refused');
      await this.startRefresh(true);
    } else {
      this.failPendingAttempt(mapPlacementWriteError(error, PLACEMENT_REFUSED_MESSAGE), 'refused');
    }
    if (this.attemptToken === token) this.attemptPromise = null;
  }

  private failPendingAttempt(saveError: string, stage: 'refused' | 'uncertain'): void {
    runInAction(() => {
      if (this.stage !== 'pending') return;
      this.stage = stage;
      this.attemptAccepted = false;
      if (stage === 'uncertain') this.uncertainReconciled = false;
      this.saveError = saveError;
    });
  }

  /** Returns to the refreshed concept list after a confirmed placement; sends no attempt. */
  diagnoseAnother(): boolean {
    if (this.disposed) return false;
    if (this.stage !== 'confirmed' || !this.attemptAccepted) return false;
    if (!this.graphFresh) return false;
    this.resetSessionState();
    return true;
  }

  /** Returns to the concept list without submitting for a replacement concept. */
  backToConcepts(): boolean {
    if (this.disposed) return false;
    if (this.stage === 'list' || this.stage === 'pending') return false;
    if (this.stage === 'uncertain' && !this.graphFresh) return false;
    this.resetSessionState();
    return true;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Arms connection status handling (called from the screen effect, not the constructor).
   * An already-ready connection is refreshed once; later refreshes follow status transitions.
   */
  start(): void {
    const wasDisposed = this.disposed;
    this.disposed = false;
    if (this.disposeStatusReaction !== null) return;
    this.lifecycle += 1;
    if (wasDisposed) {
      runInAction(() => {
        if (this.stage === 'pending') {
          this.stage = 'uncertain';
          this.attemptAccepted = false;
          this.uncertainReconciled = false;
          this.saveError = UNCERTAIN_PLACEMENT_MESSAGE;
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
