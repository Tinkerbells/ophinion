// New file (not derived from Paseo): app-local MobX shell model with per-session state.

import type { ChatSessionSummary, ChatSessionsSnapshot } from '@ophinion/protocol/llm';
import {
  EMPTY_SHELL_REGISTRY,
  closeContext as closeRegistryContext,
  registerDestination as registerRegistryDestination,
  removeDestination as removeRegistryDestination,
  releaseAttachmentUri,
  requestContext as requestRegistryContext,
  safeModelReason,
  selectDestination as selectRegistryDestination,
  type ComposerAttachment,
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

interface SubmissionPayload {
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  /** Captured when a turn fails so retry resubmits the same model selection. */
  readonly selection?: ModelSelection;
  readonly turn?: WorkspaceSendTurn;
}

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
  readonly selection: ModelSelection;
  readonly learnerMessage: ShellMessage;
  readonly stream: StreamingTurn;
  committed: boolean;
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
      send: actionBound,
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
    return id === null ? EMPTY_MESSAGES : (this.sessionData.get(id)?.messages ?? EMPTY_MESSAGES);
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

  get sendDisabledReason(): string | null {
    const id = this.activeSessionId;
    if (id !== null && this.isBusy(id)) return SHELL_BUSY_REASON;
    const modelReason = this.modelReasonForSelection(this.activeModelSelection);
    if (modelReason !== null) return modelReason;
    return this.activeDraft.trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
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
    if (previous === undefined) return;
    // Same-daemon recovery preserves drafts. A different daemon can reuse every saved id.
    for (const id of this.saved.keys()) this.forgetSession(id, false);
    for (const id of this.sessionData.keys()) {
      if (!this.localSessionIds.has(id) || this.transcripts.has(id)) this.forgetSession(id, false);
    }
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
    this.missing.delete(id);
    this.saved.set(id, summary);
    if (!this.selecting.has(id)) this.modelSelections.set(id, savedSelection(summary));
    const entry = this.sessionData.get(id);
    if (entry && entry.contextUsedTokens !== (summary.contextUsedTokens ?? null)) {
      this.patchSession(id, { contextUsedTokens: summary.contextUsedTokens ?? null });
    }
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

  messagesFor(sessionId: string): readonly ShellMessage[] {
    return this.entryFor(sessionId).messages;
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

  async send(): Promise<void> {
    if (this.disposed) return;
    const id = this.activeSessionId;
    if (id === null) {
      await this.submitHome();
      return;
    }
    const content = this.draftFor(id);
    if (this.isBusy(id) || this.modelReason(id) !== null || content.trim().length === 0) return;
    await this.dispatchSend(id, { text: content, attachments: this.attachmentsFor(id) }, 'consume');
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

  private async submitHome(): Promise<void> {
    if (this.homeSubmitting || this.disposed) return;
    if (this.modelReasonForSelection(this.activeModelSelection) !== null) return;
    if (this.homeDraft.trim().length === 0) return;
    const content = this.homeDraft;
    const selection = this.normalizedSelection(this.activeModelSelection);
    const attachments = this.homeAttachments;
    this.homeSubmitting = true;
    try {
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
    mode: 'consume' | 'retained',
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
    } else {
      this.patchSession(id, { sendError: null, restoredFailure: false });
    }
    const controller = new AbortController();
    const attachments = [...payload.attachments];
    const turn =
      payload.turn ??
      (this.persistent
        ? {
            create: this.localSessionIds.has(id),
            learnerMessageId: chatId('message'),
            assistantMessageId: chatId('message'),
            goal: this.saved.get(id)?.goal,
          }
        : undefined);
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
    mode: 'consume' | 'retained',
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
      if (this.pendingSends.get(id) !== pending || pending.committed) return;
      if (pending.controller.signal.aborted) {
        runInAction(() => this.settleStop(id, pending, error));
      } else this.recordSendFailure(id, pending, error);
    } finally {
      runInAction(() => {
        this.finishPendingSend(id, pending, succeeded);
        if (pending.committed && pending.controller.signal.reason === 'stop')
          this.releaseUnowned(pending.attachments);
        this.releaseInactiveTranscript(id);
      });
    }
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
    if (turn?.create && reply) this.firstTurnCommitted(id);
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
    if (pending.turn?.create && partial) this.firstTurnCommitted(id);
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

  private historyForSend(id: string): readonly ShellMessage[] {
    const history: ShellMessage[] = [];
    for (const message of this.entryFor(id).messages) {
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
}
