// New file (not derived from Paseo): app-local MobX view model for provider-free graph editing.

import {
  LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH,
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_CONCEPT_TOPIC_MAX_LENGTH,
  LEARNING_DEFAULT_TOPIC,
  LEARNING_PREREQUISITES_MAX_COUNT,
} from '@ophinion/protocol/learning/descriptor';
import type { ConceptInput, LearningConceptView } from '@ophinion/protocol/learning/descriptor';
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
  PracticeWriteError,
  type PracticeConnection,
  type PracticeWriteErrorKind,
} from '../practice/connection';

export type GraphSnapshot = 'disconnected' | 'loading' | 'ready' | 'failed';

export interface GraphTopicGroup {
  readonly topic: string;
  readonly concepts: readonly LearningConceptView[];
}

export const BLANK_CONCEPT_TITLE_ERROR = 'Enter a concept title.';
export const CONCEPT_TITLE_TOO_LONG_ERROR = `Keep the title to ${LEARNING_CONCEPT_TITLE_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_DESCRIPTION_TOO_LONG_ERROR = `Keep the description to ${LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_TOPIC_TOO_LONG_ERROR = `Keep the topic to ${LEARNING_CONCEPT_TOPIC_MAX_LENGTH} characters or fewer.`;
export const CONCEPT_SAVE_FAILED_MESSAGE =
  'The concept could not be saved. Check the details and try again.';
export const PREREQUISITES_SAVE_FAILED_MESSAGE =
  'The prerequisites could not be saved. Check your selection and try again.';
export const CONCEPT_REMOVE_REFUSED_MESSAGE =
  'The concept could not be removed. Check the graph and try again.';
export const CONCEPT_LIMIT_MESSAGE =
  'The graph has reached the maximum number of concepts. Remove one before adding another.';
export const PREREQUISITE_SELF_MESSAGE = 'A concept cannot be its own prerequisite.';
export const PREREQUISITE_LIMIT_MESSAGE = `Choose at most ${LEARNING_PREREQUISITES_MAX_COUNT} prerequisites.`;
export const PREREQUISITE_CYCLE_MESSAGE =
  'Those prerequisites would create a cycle. Choose prerequisites that do not depend on this concept.';
export const PREREQUISITE_MISSING_MESSAGE =
  'A chosen prerequisite is no longer in the graph. Refresh the graph and choose again.';
export const CONCEPT_MISSING_MESSAGE =
  'This concept is no longer in the graph. Refresh the graph and return to the concepts list.';
export const CONCEPT_HAS_DEPENDENTS_MESSAGE =
  'Other concepts still depend on this one. Remove those prerequisite links first.';
export const CONCEPT_UNAVAILABLE_MESSAGE =
  'This concept is no longer in the graph. Return to the concepts list to continue.';
export const CONCEPT_SAVE_RECONCILE_MESSAGE =
  'The save could not be confirmed. Your values are kept; refresh the graph before trying again.';
export const PREREQUISITE_SAVE_RECONCILE_MESSAGE =
  'The prerequisite save could not be confirmed. Your selection is kept; refresh the graph before trying again.';
export const REMOVE_UNCERTAIN_MESSAGE =
  'The connection closed before the daemon confirmed the removal. The graph will refresh to check whether it was removed.';
export const REMOVE_STILL_PRESENT_MESSAGE =
  'The concept is still in the graph. Check the graph before trying again.';
export const NOT_READY_MESSAGE = 'Graph data is not ready. Refresh and try again.';
export const REFRESH_FAILED_MESSAGE = 'Could not refresh the graph. Try again.';
export const CONNECTION_FAILED_MESSAGE =
  'Could not connect to the daemon. Check the address and token, then try again.';

const EMPTY_CONCEPTS: readonly LearningConceptView[] = Object.freeze([]);
const EMPTY_IDS: readonly string[] = Object.freeze([]);
const EMPTY_GROUPS: readonly GraphTopicGroup[] = Object.freeze([]);
const EMPTY_TITLES: ReadonlyMap<string, string> = new Map();
const MAX_ERROR_LENGTH = 300;

let localIdCounter = 0;

function createConceptId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return `concept-${cryptoApi.randomUUID()}`;
  }
  localIdCounter += 1;
  const base = `concept-${Date.now().toString(36)}-${localIdCounter.toString(36)}`;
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

function compareText(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  }
  return a < b ? -1 : 1;
}

interface ConceptDraftValidation {
  readonly title: string;
  readonly description: string;
  readonly topic: string;
  readonly titleError: string | null;
  readonly descriptionError: string | null;
  readonly topicError: string | null;
}

function validateConceptDraft(
  draftTitle: string,
  draftDescription: string,
  draftTopic: string,
): ConceptDraftValidation {
  const title = draftTitle.trim();
  const description = draftDescription.trim();
  const topicText = draftTopic.trim();
  const topic = topicText.length === 0 ? LEARNING_DEFAULT_TOPIC : topicText;
  let titleError: string | null = null;
  if (title.length === 0) titleError = BLANK_CONCEPT_TITLE_ERROR;
  else if (title.length > LEARNING_CONCEPT_TITLE_MAX_LENGTH) {
    titleError = CONCEPT_TITLE_TOO_LONG_ERROR;
  }
  const descriptionError =
    description.length > LEARNING_CONCEPT_DESCRIPTION_MAX_LENGTH
      ? CONCEPT_DESCRIPTION_TOO_LONG_ERROR
      : null;
  const topicError =
    topic.length > LEARNING_CONCEPT_TOPIC_MAX_LENGTH ? CONCEPT_TOPIC_TOO_LONG_ERROR : null;
  return { title, description, topic, titleError, descriptionError, topicError };
}

function compareConcepts(left: LearningConceptView, right: LearningConceptView): number {
  const topic = compareText(left.topic, right.topic);
  if (topic !== 0) return topic;
  const title = compareText(left.title, right.title);
  if (title !== 0) return title;
  return compareText(left.id, right.id);
}

function matchesQuery(concept: LearningConceptView, query: string): boolean {
  if (query.length === 0) return true;
  if (concept.title.toLowerCase().includes(query)) return true;
  if (concept.topic.toLowerCase().includes(query)) return true;
  const description = concept.description;
  return description !== undefined && description.toLowerCase().includes(query);
}

function uniqueIds(ids: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function mapGraphWriteError(error: unknown, fallback: string): string {
  if (isUncertainWriteError(error)) {
    return safeErrorMessage(error, fallback);
  }
  if (error instanceof PracticeWriteError) {
    switch (error.domainCode) {
      case 'learning.prerequisite_cycle':
        return PREREQUISITE_CYCLE_MESSAGE;
      case 'learning.prerequisite_missing':
        return PREREQUISITE_MISSING_MESSAGE;
      case 'learning.concept_missing':
        return CONCEPT_MISSING_MESSAGE;
      case 'learning.has_dependents':
        return CONCEPT_HAS_DEPENDENTS_MESSAGE;
      case 'learning.concepts_limit':
        return CONCEPT_LIMIT_MESSAGE;
      case 'learning.invalid_input':
        return fallback;
      default:
        break;
    }
  }
  return safeErrorMessage(error, fallback);
}

/**
 * View model for browsing and editing the daemon-owned concept graph. The connection owns all
 * confirmed graph/plan state and writes; the model keeps drafts, applies validation and maps
 * refusals/uncertain outcomes into safe user-facing states.
 */
export class GraphModel {
  readonly connection: PracticeConnection;

  // Connection form state: endpoint stays for correction, token clears on handoff.
  endpointDraft = '';
  tokenDraft = '';

  // Confirmed list filter.
  search = '';

  // Read snapshot state.
  refreshing = false;
  refreshError: string | null = null;

  // Editor state.
  creating = false;
  editingId: string | null = null;
  draftTitle = '';
  draftDescription = '';
  draftTopic = '';
  draftTitleError: string | null = null;
  draftDescriptionError: string | null = null;
  draftTopicError: string | null = null;
  writeError: string | null = null;
  writeErrorKind: PracticeWriteErrorKind | null = null;
  pendingCreateId: string | null = null;
  upsertAccepted = false;
  upsertUncertain = false;
  savedRefreshPending = false;

  // Prerequisite editor state.
  prerequisiteDraft: readonly string[] = EMPTY_IDS;
  prerequisiteSearch = '';
  prerequisiteError: string | null = null;
  savingPrerequisites = false;

  // Concept write state.
  savingConcept = false;

  // Removal state.
  removeConfirmId: string | null = null;
  removeError: string | null = null;
  removalUncertain = false;
  removing = false;

  private readonly loaded = observable.box(false);
  private readonly connectFailure = observable.box<string | null>(null);
  private disposeStatusReaction: (() => void) | null = null;

  private disposed = false;
  private lifecycle = 0;
  private refreshEpoch = 0;
  private refreshPromise: Promise<void> | null = null;
  private createToken = 0;
  private conceptSavePromise: Promise<void> | null = null;
  private prerequisiteToken = 0;
  private prerequisiteSavePromise: Promise<void> | null = null;
  private removalToken = 0;
  private removalPromise: Promise<void> | null = null;
  private pendingRemovalId: string | null = null;

  constructor(connection: PracticeConnection) {
    this.connection = connection;
    makeObservable(this, {
      endpointDraft: observableRef,
      tokenDraft: observableRef,
      search: observableRef,
      refreshing: observableRef,
      refreshError: observableRef,
      creating: observableRef,
      editingId: observableRef,
      draftTitle: observableRef,
      draftDescription: observableRef,
      draftTopic: observableRef,
      draftTitleError: observableRef,
      draftDescriptionError: observableRef,
      draftTopicError: observableRef,
      writeError: observableRef,
      writeErrorKind: observableRef,
      pendingCreateId: observableRef,
      upsertAccepted: observableRef,
      upsertUncertain: observableRef,
      savedRefreshPending: observableRef,
      prerequisiteDraft: observableRef,
      prerequisiteSearch: observableRef,
      prerequisiteError: observableRef,
      savingPrerequisites: observableRef,
      savingConcept: observableRef,
      removeConfirmId: observableRef,
      removeError: observableRef,
      removalUncertain: observableRef,
      removing: observableRef,
      connectionStatus: computed,
      connectionError: computed,
      connecting: computed,
      connectError: computed,
      snapshot: computed,
      snapshotError: computed,
      writeInFlight: computed,
      busy: computed,
      editorOpen: computed,
      canWrite: computed,
      concepts: computed,
      filteredConcepts: computed,
      groups: computed,
      hasConcepts: computed,
      emptyGraph: computed,
      searchResultsEmpty: computed,
      conceptTitles: computed,
      editingConcept: computed,
      editUnavailable: computed,
      prerequisiteOptions: computed,
      missingPrerequisiteIds: computed,
      removeDependents: computed,
      start: actionBound,
      dispose: actionBound,
      setEndpointDraft: actionBound,
      setTokenDraft: actionBound,
      connect: actionBound,
      disconnect: actionBound,
      refresh: actionBound,
      retryRefresh: actionBound,
      setSearch: actionBound,
      openCreate: actionBound,
      openEdit: actionBound,
      closeEditor: actionBound,
      updateDraftTitle: actionBound,
      updateDraftDescription: actionBound,
      updateDraftTopic: actionBound,
      saveConcept: actionBound,
      setPrerequisiteSearch: actionBound,
      togglePrerequisite: actionBound,
      savePrerequisites: actionBound,
      requestRemove: actionBound,
      cancelRemove: actionBound,
      confirmRemove: actionBound,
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
    if (this.busy) {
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
    if (this.busy) {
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

  // -------------------------------------------------------------------------
  // Authoritative snapshot view
  // -------------------------------------------------------------------------

  get snapshot(): GraphSnapshot {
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

  get writeInFlight(): boolean {
    return this.savingConcept || this.savingPrerequisites || this.removing;
  }

  get busy(): boolean {
    return (
      this.writeInFlight || this.upsertAccepted || this.upsertUncertain || this.removalUncertain
    );
  }

  get editorOpen(): boolean {
    return this.creating || this.editingId !== null;
  }

  get canWrite(): boolean {
    return (
      this.snapshot === 'ready' &&
      this.connection.status === 'ready' &&
      !this.busy &&
      !this.savedRefreshPending &&
      !this.refreshing
    );
  }

  /** Confirmed concepts sorted by topic, title and identifier. */
  get concepts(): readonly LearningConceptView[] {
    if (this.snapshot !== 'ready') return EMPTY_CONCEPTS;
    return [...this.connection.graph].sort(compareConcepts);
  }

  get filteredConcepts(): readonly LearningConceptView[] {
    const all = this.concepts;
    if (all.length === 0) return EMPTY_CONCEPTS;
    const query = this.search.trim().toLowerCase();
    if (query.length === 0) return all;
    return all.filter((concept) => matchesQuery(concept, query));
  }

  /** Filtered confirmed concepts grouped into contiguous topic sections. */
  get groups(): readonly GraphTopicGroup[] {
    const concepts = this.filteredConcepts;
    if (concepts.length === 0) return EMPTY_GROUPS;
    const groups: Array<{ topic: string; concepts: LearningConceptView[] }> = [];
    let current: { topic: string; concepts: LearningConceptView[] } | null = null;
    for (const concept of concepts) {
      if (current === null || current.topic !== concept.topic) {
        current = { topic: concept.topic, concepts: [] };
        groups.push(current);
      }
      current.concepts.push(concept);
    }
    return groups.map((group) => ({
      topic: group.topic,
      concepts: Object.freeze(group.concepts),
    }));
  }

  get hasConcepts(): boolean {
    return this.snapshot === 'ready' && this.connection.graph.length > 0;
  }

  get emptyGraph(): boolean {
    return this.snapshot === 'ready' && this.connection.graph.length === 0;
  }

  get searchResultsEmpty(): boolean {
    return (
      this.snapshot === 'ready' &&
      this.connection.graph.length > 0 &&
      this.filteredConcepts.length === 0
    );
  }

  get conceptTitles(): ReadonlyMap<string, string> {
    if (this.snapshot !== 'ready') return EMPTY_TITLES;
    return new Map(this.connection.graph.map((concept) => [concept.id, concept.title]));
  }

  get editingConcept(): LearningConceptView | null {
    if (this.editingId === null || this.snapshot !== 'ready') return null;
    return this.connection.graph.find((concept) => concept.id === this.editingId) ?? null;
  }

  get editUnavailable(): boolean {
    return (
      this.editingId !== null &&
      !this.creating &&
      this.snapshot === 'ready' &&
      this.editingConcept === null
    );
  }

  get prerequisiteOptions(): readonly LearningConceptView[] {
    if (this.editingId === null || this.creating || this.snapshot !== 'ready') {
      return EMPTY_CONCEPTS;
    }
    const selfId = this.editingId;
    const query = this.prerequisiteSearch.trim().toLowerCase();
    return this.concepts.filter((concept) => concept.id !== selfId && matchesQuery(concept, query));
  }

  /** Selected prerequisites that disappeared from the confirmed graph, kept so they can be removed. */
  get missingPrerequisiteIds(): readonly string[] {
    if (this.editingId === null || this.creating || this.snapshot !== 'ready') {
      return EMPTY_IDS;
    }
    const known = new Set(this.connection.graph.map((concept) => concept.id));
    return this.prerequisiteDraft.filter((id) => !known.has(id));
  }

  /** Confirmed concepts that still list the pending removal as a prerequisite. */
  get removeDependents(): readonly LearningConceptView[] {
    const id = this.removeConfirmId;
    if (id === null || this.snapshot !== 'ready') return EMPTY_CONCEPTS;
    return this.concepts.filter(
      (concept) => concept.id !== id && concept.prerequisites.includes(id),
    );
  }

  isPrerequisiteSelected(conceptId: string): boolean {
    return this.prerequisiteDraft.includes(conceptId);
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
      this.reconcileAfterRefresh();
    });
    this.refreshPromise = null;
  }

  private isCurrentEpoch(epoch: number): boolean {
    return !this.disposed && this.refreshEpoch === epoch;
  }

  /** Reconciles accepted/uncertain writes against the freshly read authoritative graph. */
  private reconcileAfterRefresh(): void {
    this.reconcileAcceptedUpsert();
    this.reconcileUncertainUpsert();
    this.reconcileUncertainRemoval();
  }

  private reconcileAcceptedUpsert(): void {
    const retryingConfirmation = this.savedRefreshPending;
    this.savedRefreshPending = false;
    if (!this.upsertAccepted && !retryingConfirmation) return;
    this.upsertAccepted = false;
    if (!this.creating) return;
    if (!retryingConfirmation) {
      this.resetEditorFields();
      return;
    }
    const id = this.pendingCreateId;
    const confirmed = id !== null && this.connection.graph.some((concept) => concept.id === id);
    if (confirmed) {
      this.resetEditorFields();
      return;
    }
    this.writeError = CONCEPT_SAVE_RECONCILE_MESSAGE;
    this.writeErrorKind = 'uncertain';
  }

  private reconcileUncertainUpsert(): void {
    if (!this.upsertUncertain) return;
    const id = this.creating ? this.pendingCreateId : this.editingId;
    const confirmed = id !== null && this.connection.graph.some((concept) => concept.id === id);
    if (this.creating) {
      if (confirmed) {
        this.resetEditorFields();
        return;
      }
      this.upsertUncertain = false;
      this.writeError = CONCEPT_SAVE_RECONCILE_MESSAGE;
      this.writeErrorKind = 'uncertain';
      return;
    }
    this.upsertUncertain = false;
    this.writeError = confirmed ? CONCEPT_SAVE_RECONCILE_MESSAGE : CONCEPT_MISSING_MESSAGE;
    this.writeErrorKind = 'uncertain';
  }

  private reconcileUncertainRemoval(): void {
    if (!this.removalUncertain) return;
    const id = this.pendingRemovalId;
    this.removalUncertain = false;
    this.pendingRemovalId = null;
    if (id === null) return;
    if (this.connection.graph.some((concept) => concept.id === id)) {
      this.removeError = REMOVE_STILL_PRESENT_MESSAGE;
      return;
    }
    this.removeConfirmId = null;
    this.removeError = null;
    if (this.editingId === id) this.resetEditorFields();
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

  private resetSessionState(): void {
    this.createToken += 1;
    this.prerequisiteToken += 1;
    this.removalToken += 1;
    this.conceptSavePromise = null;
    this.prerequisiteSavePromise = null;
    this.removalPromise = null;
    runInAction(() => {
      this.search = '';
      this.resetEditorFields();
    });
  }

  private resetEditorFields(): void {
    this.creating = false;
    this.editingId = null;
    this.draftTitle = '';
    this.draftDescription = '';
    this.draftTopic = '';
    this.draftTitleError = null;
    this.draftDescriptionError = null;
    this.draftTopicError = null;
    this.writeError = null;
    this.writeErrorKind = null;
    this.pendingCreateId = null;
    this.upsertAccepted = false;
    this.upsertUncertain = false;
    this.savedRefreshPending = false;
    this.prerequisiteDraft = EMPTY_IDS;
    this.prerequisiteSearch = '';
    this.prerequisiteError = null;
    this.removeConfirmId = null;
    this.removeError = null;
    this.removalUncertain = false;
    this.pendingRemovalId = null;
  }

  // -------------------------------------------------------------------------
  // List filter and editor lifecycle
  // -------------------------------------------------------------------------

  setSearch(value: string): void {
    if (this.disposed) return;
    this.search = value;
  }

  openCreate(): void {
    if (this.disposed || this.busy) return;
    this.createToken += 1;
    this.prerequisiteToken += 1;
    this.removalToken += 1;
    runInAction(() => {
      this.resetEditorFields();
      this.creating = true;
    });
  }

  openEdit(conceptId: string): boolean {
    if (this.disposed || this.busy) return false;
    if (this.editingId === conceptId && !this.creating) return true;
    if (this.snapshot !== 'ready') return false;
    const concept = this.connection.graph.find((entry) => entry.id === conceptId);
    if (concept === undefined) return false;
    this.createToken += 1;
    this.prerequisiteToken += 1;
    this.removalToken += 1;
    runInAction(() => {
      this.resetEditorFields();
      this.editingId = concept.id;
      this.draftTitle = concept.title;
      this.draftDescription = concept.description ?? '';
      this.draftTopic = concept.topic;
      this.prerequisiteDraft = uniqueIds(concept.prerequisites);
    });
    return true;
  }

  closeEditor(): void {
    if (this.disposed || this.busy) return;
    this.createToken += 1;
    this.prerequisiteToken += 1;
    this.removalToken += 1;
    runInAction(() => {
      this.resetEditorFields();
    });
  }

  updateDraftTitle(value: string): void {
    if (this.disposed || this.busy) return;
    this.draftTitle = value;
    this.draftTitleError = null;
    this.writeError = null;
    this.writeErrorKind = null;
  }

  updateDraftDescription(value: string): void {
    if (this.disposed || this.busy) return;
    this.draftDescription = value;
    this.draftDescriptionError = null;
    this.writeError = null;
    this.writeErrorKind = null;
  }

  updateDraftTopic(value: string): void {
    if (this.disposed || this.busy) return;
    this.draftTopic = value;
    this.draftTopicError = null;
    this.writeError = null;
    this.writeErrorKind = null;
  }

  // -------------------------------------------------------------------------
  // Concept create/edit
  // -------------------------------------------------------------------------

  private conceptSaveBlocker(): string | null {
    if (!this.creating && this.editUnavailable) return CONCEPT_UNAVAILABLE_MESSAGE;
    if (this.snapshot !== 'ready' || this.connection.status !== 'ready') {
      return NOT_READY_MESSAGE;
    }
    return null;
  }

  /**
   * Saves the create or edit form once. Duplicate calls while pending return the same promise,
   * validation failures send nothing, and refused/uncertain outcomes keep the draft and identity.
   */
  saveConcept(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.savingConcept) return this.conceptSavePromise ?? Promise.resolve();
    if (this.busy || !this.editorOpen) return Promise.resolve();

    const blocker = this.conceptSaveBlocker();
    if (blocker !== null) {
      runInAction(() => {
        this.writeError = blocker;
        this.writeErrorKind = 'refused';
      });
      return Promise.resolve();
    }
    const validation = validateConceptDraft(
      this.draftTitle,
      this.draftDescription,
      this.draftTopic,
    );
    if (
      validation.titleError !== null ||
      validation.descriptionError !== null ||
      validation.topicError !== null
    ) {
      runInAction(() => {
        this.draftTitleError = validation.titleError;
        this.draftDescriptionError = validation.descriptionError;
        this.draftTopicError = validation.topicError;
      });
      return Promise.resolve();
    }

    const id = this.creating ? (this.pendingCreateId ?? createConceptId()) : this.editingId;
    if (id === null) return Promise.resolve();
    const concept: ConceptInput = {
      id,
      title: validation.title,
      ...(validation.description.length > 0 ? { description: validation.description } : {}),
      topic: validation.topic,
    };
    const token = ++this.createToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      if (this.creating) this.pendingCreateId = id;
      this.savingConcept = true;
      this.writeError = null;
      this.writeErrorKind = null;
      this.draftTitleError = null;
      this.draftDescriptionError = null;
      this.draftTopicError = null;
    });
    const promise = this.performSaveConcept(concept, token, lifecycle);
    this.conceptSavePromise = promise;
    return promise;
  }

  private async performSaveConcept(
    concept: ConceptInput,
    token: number,
    lifecycle: number,
  ): Promise<void> {
    try {
      await this.connection.updateConcept(concept);
    } catch (error) {
      if (!this.isCurrentWrite(token, lifecycle)) return;
      if (isUncertainWriteError(error)) {
        runInAction(() => {
          this.writeError = mapGraphWriteError(error, CONCEPT_SAVE_FAILED_MESSAGE);
          this.writeErrorKind = 'uncertain';
          this.upsertUncertain = true;
        });
        await this.startRefresh(true);
        if (!this.isCurrentWrite(token, lifecycle)) return;
        runInAction(() => {
          this.savingConcept = false;
        });
        this.conceptSavePromise = null;
        return;
      }
      runInAction(() => {
        this.savingConcept = false;
        this.writeError = mapGraphWriteError(error, CONCEPT_SAVE_FAILED_MESSAGE);
        this.writeErrorKind = 'refused';
      });
      this.conceptSavePromise = null;
      return;
    }
    if (!this.isCurrentWrite(token, lifecycle)) return;
    runInAction(() => {
      this.upsertAccepted = true;
      this.writeError = null;
      this.writeErrorKind = null;
    });
    await this.startRefresh(true);
    if (!this.isCurrentWrite(token, lifecycle)) return;
    runInAction(() => {
      if (this.upsertAccepted) {
        this.upsertAccepted = false;
        this.savedRefreshPending = true;
      }
      this.savingConcept = false;
    });
    this.conceptSavePromise = null;
  }

  private isCurrentWrite(token: number, lifecycle: number): boolean {
    return !this.disposed && lifecycle === this.lifecycle && token === this.createToken;
  }

  // -------------------------------------------------------------------------
  // Prerequisites
  // -------------------------------------------------------------------------

  setPrerequisiteSearch(value: string): void {
    if (this.disposed) return;
    this.prerequisiteSearch = value;
  }

  togglePrerequisite(conceptId: string): void {
    if (this.disposed || this.busy) return;
    if (this.editingId === null || this.creating) return;
    if (conceptId === this.editingId) return;
    const selected = this.prerequisiteDraft.includes(conceptId);
    if (!selected && !this.connection.graph.some((concept) => concept.id === conceptId)) return;
    runInAction(() => {
      this.prerequisiteDraft = selected
        ? this.prerequisiteDraft.filter((id) => id !== conceptId)
        : [...this.prerequisiteDraft, conceptId];
      this.prerequisiteError = null;
      this.writeError = null;
      this.writeErrorKind = null;
    });
  }

  /** Saves the selected prerequisites for the edited concept as one write. */
  savePrerequisites(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.savingPrerequisites) return this.prerequisiteSavePromise ?? Promise.resolve();
    if (this.busy) return Promise.resolve();
    if (this.creating || this.editingId === null) return Promise.resolve();
    if (this.editUnavailable) {
      runInAction(() => {
        this.prerequisiteError = CONCEPT_UNAVAILABLE_MESSAGE;
      });
      return Promise.resolve();
    }
    if (this.snapshot !== 'ready' || this.connection.status !== 'ready') {
      runInAction(() => {
        this.prerequisiteError = NOT_READY_MESSAGE;
      });
      return Promise.resolve();
    }
    const conceptId = this.editingId;
    const selected = uniqueIds(this.prerequisiteDraft);
    if (selected.includes(conceptId)) {
      runInAction(() => {
        this.prerequisiteError = PREREQUISITE_SELF_MESSAGE;
      });
      return Promise.resolve();
    }
    if (selected.length > LEARNING_PREREQUISITES_MAX_COUNT) {
      runInAction(() => {
        this.prerequisiteError = PREREQUISITE_LIMIT_MESSAGE;
      });
      return Promise.resolve();
    }
    const token = ++this.prerequisiteToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      this.savingPrerequisites = true;
      this.prerequisiteError = null;
    });
    const promise = this.performSavePrerequisites(conceptId, selected, token, lifecycle);
    this.prerequisiteSavePromise = promise;
    return promise;
  }

  private async performSavePrerequisites(
    conceptId: string,
    prerequisites: readonly string[],
    token: number,
    lifecycle: number,
  ): Promise<void> {
    try {
      await this.connection.setPrerequisites(conceptId, [...prerequisites]);
    } catch (error) {
      if (!this.isCurrentPrerequisite(token, lifecycle)) return;
      if (isUncertainWriteError(error)) {
        runInAction(() => {
          this.prerequisiteError = mapGraphWriteError(error, PREREQUISITES_SAVE_FAILED_MESSAGE);
        });
        await this.startRefresh(true);
        if (!this.isCurrentPrerequisite(token, lifecycle)) return;
        runInAction(() => {
          this.savingPrerequisites = false;
          this.prerequisiteError = PREREQUISITE_SAVE_RECONCILE_MESSAGE;
        });
        this.prerequisiteSavePromise = null;
        return;
      }
      runInAction(() => {
        this.savingPrerequisites = false;
        this.prerequisiteError = mapGraphWriteError(error, PREREQUISITES_SAVE_FAILED_MESSAGE);
      });
      this.prerequisiteSavePromise = null;
      return;
    }
    if (!this.isCurrentPrerequisite(token, lifecycle)) return;
    await this.startRefresh(true);
    if (!this.isCurrentPrerequisite(token, lifecycle)) return;
    runInAction(() => {
      this.savingPrerequisites = false;
      if (this.editingId === conceptId && !this.creating) {
        const confirmed = this.connection.graph.find((concept) => concept.id === conceptId);
        if (confirmed !== undefined) this.prerequisiteDraft = uniqueIds(confirmed.prerequisites);
      }
    });
    this.prerequisiteSavePromise = null;
  }

  private isCurrentPrerequisite(token: number, lifecycle: number): boolean {
    return !this.disposed && lifecycle === this.lifecycle && token === this.prerequisiteToken;
  }

  // -------------------------------------------------------------------------
  // Removal
  // -------------------------------------------------------------------------

  requestRemove(conceptId: string): void {
    if (this.disposed || this.busy) return;
    if (this.snapshot !== 'ready') return;
    if (!this.connection.graph.some((concept) => concept.id === conceptId)) return;
    runInAction(() => {
      this.removeConfirmId = conceptId;
      this.removeError = null;
      this.removalUncertain = false;
      this.pendingRemovalId = null;
    });
  }

  cancelRemove(): void {
    if (this.disposed || this.busy) return;
    this.removalToken += 1;
    runInAction(() => {
      this.removeConfirmId = null;
      this.removeError = null;
      this.removalUncertain = false;
      this.pendingRemovalId = null;
    });
  }

  /** Confirms one removal. Uncertain outcomes refresh and reconcile before allowing a retry. */
  confirmRemove(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.removing) return this.removalPromise ?? Promise.resolve();
    if (this.busy) return Promise.resolve();
    const id = this.removeConfirmId;
    if (id === null) return Promise.resolve();
    if (this.snapshot !== 'ready' || this.connection.status !== 'ready') {
      runInAction(() => {
        this.removeError = NOT_READY_MESSAGE;
      });
      return Promise.resolve();
    }
    const token = ++this.removalToken;
    const lifecycle = this.lifecycle;
    runInAction(() => {
      this.removing = true;
      this.removeError = null;
      this.removalUncertain = false;
      this.pendingRemovalId = null;
    });
    const promise = this.performRemove(id, token, lifecycle);
    this.removalPromise = promise;
    return promise;
  }

  private async performRemove(id: string, token: number, lifecycle: number): Promise<void> {
    try {
      await this.connection.removeConcept(id);
    } catch (error) {
      if (!this.isCurrentRemoval(token, lifecycle)) return;
      if (isUncertainWriteError(error)) {
        runInAction(() => {
          this.removalUncertain = true;
          this.pendingRemovalId = id;
          this.removeError = mapGraphWriteError(error, REMOVE_UNCERTAIN_MESSAGE);
        });
        await this.startRefresh(true);
        if (!this.isCurrentRemoval(token, lifecycle)) return;
        runInAction(() => {
          this.removing = false;
        });
        this.removalPromise = null;
        return;
      }
      runInAction(() => {
        this.removing = false;
        this.removeError = mapGraphWriteError(error, CONCEPT_REMOVE_REFUSED_MESSAGE);
      });
      this.removalPromise = null;
      return;
    }
    if (!this.isCurrentRemoval(token, lifecycle)) return;
    runInAction(() => {
      this.removeConfirmId = null;
      this.removeError = null;
      if (this.editingId === id) this.resetEditorFields();
    });
    await this.startRefresh(true);
    if (!this.isCurrentRemoval(token, lifecycle)) return;
    runInAction(() => {
      this.removing = false;
    });
    this.removalPromise = null;
  }

  private isCurrentRemoval(token: number, lifecycle: number): boolean {
    return !this.disposed && lifecycle === this.lifecycle && token === this.removalToken;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Arms connection status handling. An already-ready connection is refreshed once. */
  start(): void {
    const wasDisposed = this.disposed;
    this.disposed = false;
    if (this.disposeStatusReaction !== null) return;
    this.lifecycle += 1;
    if (wasDisposed) {
      this.createToken += 1;
      this.prerequisiteToken += 1;
      this.removalToken += 1;
      runInAction(() => {
        this.savingConcept = false;
        this.savingPrerequisites = false;
        this.removing = false;
        if (this.upsertUncertain) {
          this.writeError = CONCEPT_SAVE_RECONCILE_MESSAGE;
          this.upsertUncertain = false;
        }
        if (this.removalUncertain) {
          this.removeError = REMOVE_UNCERTAIN_MESSAGE;
          this.removalUncertain = false;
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
    this.createToken += 1;
    this.prerequisiteToken += 1;
    this.removalToken += 1;
    this.conceptSavePromise = null;
    this.prerequisiteSavePromise = null;
    this.removalPromise = null;
    this.tokenDraft = '';
    this.disposeStatusReaction?.();
    this.disposeStatusReaction = null;
  }
}
