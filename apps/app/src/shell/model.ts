// New file (not derived from Paseo): app-local MobX shell model with per-session state.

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
  UnavailableWorkspaceSource,
  workspaceSendReason,
  type WorkspaceReply,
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

/**
 * Single app-local shell state. History comes only from the injected `WorkspaceSource`;
 * local sessions and drafts stay session-only and are never presented as saved history.
 */
export class ShellModel {
  sidebarOpen = false;
  search = '';
  sessions: readonly ShellSessionSummary[] = [];
  sessionsStatus: SessionsStatus = 'idle';
  sessionsError: string | null = null;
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
      sessionsError: observableRef,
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
      selectSession: actionBound,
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
    this.disposed = false;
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
    return id === null ? null : (this.sessions.find((item) => item.id === id)?.title ?? null);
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

  async loadSessions(): Promise<void> {
    if (this.disposed || this.sessionsStatus === 'loading') return;
    this.sessionsStatus = 'loading';
    this.sessionsError = null;
    try {
      const remote = await this.source.listSessions();
      if (this.disposed) return;
      runInAction(() => {
        const remoteIds = new Set(remote.map((session) => session.id));
        const local = this.sessions.filter(
          (session) => this.localSessionIds.has(session.id) && !remoteIds.has(session.id),
        );
        this.sessions = [...local, ...remote];
        this.sessionsStatus = 'ready';
        this.sessionsError = null;
      });
    } catch {
      if (this.disposed) return;
      runInAction(() => {
        this.sessionsStatus = 'error';
        this.sessionsError = SHELL_SESSIONS_ERROR;
      });
    }
  }

  async selectSession(id: string): Promise<void> {
    if (this.disposed) return;
    this.activeSessionId = id;
    if (this.entryFor(id).status !== 'ready') await this.loadSession(id);
  }

  async loadSession(id: string): Promise<void> {
    if (this.disposed || this.entryFor(id).status === 'loading') return;
    this.patchSession(id, { status: 'loading', error: null });
    try {
      const session = await this.source.loadSession(id);
      if (this.disposed) return;
      const previousAccepted = this.acceptedAttachments.get(id);
      const replacedAttachments = [
        ...(previousAccepted?.values() ?? []),
        ...this.entryFor(id).messages.flatMap((message) => message.attachments ?? []),
      ];
      runInAction(() => {
        this.patchSession(id, {
          messages: session.messages,
          status: 'ready',
          error: null,
          contextUsedTokens: session.contextUsedTokens ?? null,
        });
        this.acceptedAttachments.delete(id);
        this.upsertSummary(id, session.title);
      });
      this.releaseUnowned(replacedAttachments);
    } catch {
      if (this.disposed) return;
      runInAction(() => {
        this.patchSession(id, { status: 'error', error: SHELL_SESSION_ERROR });
      });
    }
  }

  newSession(): string {
    const id = this.nextLocalSessionId();
    this.sessions = [{ id, title: NEW_SESSION_TITLE, busy: false }, ...this.sessions];
    this.patchSession(id, { status: 'ready', busy: false });
    this.activeSessionId = id;
    return id;
  }

  /** Creates an independent local branch ending at the selected message, without sending. */
  forkSession(sourceSessionId: string, messageId: string): string | null {
    if (this.disposed) return null;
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
    this.activeSessionId = id;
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
    return this.entryFor(sessionId).contextUsedTokens ?? undefined;
  }

  isBusy(sessionId: string): boolean {
    if (this.entryFor(sessionId).busy) return true;
    return this.sessions.some((session) => session.id === sessionId && session.busy === true);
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
    await this.dispatchSend(id, { text: content, attachments: this.attachmentsFor(id) }, 'consume');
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
    controller.abort();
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

  selectModel(sessionId: string, selection: ModelSelection): void {
    const next = this.normalizedSelection(selection);
    if (next.modelId === undefined) this.modelSelections.delete(sessionId);
    else this.modelSelections.set(sessionId, next);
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
    for (const id of this.sessionData.keys()) {
      this.patchSession(id, {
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
          },
          restoredFailure: false,
        });
        return;
      }
      if (this.draftRevision(id) === pending.revision) {
        this.setDraftValue(id, pending.text);
        this.setAttachmentsValue(id, pending.attachments);
        this.bumpDraftRevision(id);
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
        },
        restoredFailure: false,
      });
    });
  }

  private clearFailureState(id: string): void {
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
    if (this.modelCatalog.length === 0) return SHELL_NO_MODEL_REASON;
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
    const learnerMessage: ShellMessage = {
      id: this.nextMessageId(this.entryFor(id).messages),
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
      stream: createStreamingTurn(),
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
      this.patchSession(id, { busy: false });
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

  private async dispatchSend(
    id: string,
    payload: SubmissionPayload,
    mode: 'consume' | 'retained',
  ): Promise<void> {
    if (this.disposed) return;
    const requestedSelection = payload.selection ?? this.modelSelectionFor(id);
    const model = this.usableModelForSelection(requestedSelection);
    if (model === null || this.isBusy(id)) return;
    const level = requestedSelection.reasoningLevel;
    const levels = model.reasoningLevels;
    const reasoningLevel = level && levels?.includes(level) ? level : levels?.[0];
    const selection: ModelSelection =
      reasoningLevel !== undefined ? { modelId: model.id, reasoningLevel } : { modelId: model.id };
    const history = this.historyForSend(id);
    const pending = this.startPendingSend(id, payload, mode, selection);
    const observer = this.turnObserverFor(id, pending);
    let outcome: 'success' | 'failure' | null = null;
    try {
      const reply: WorkspaceReply | void = await this.source.sendMessage(
        id,
        pending.text,
        selection,
        pending.controller.signal,
        pending.attachments.length > 0 ? pending.attachments : undefined,
        history,
        observer,
      );
      if (!this.isCurrentSend(id, pending.controller)) return;
      outcome = 'success';
      this.finishTurnStream(pending.stream);
      runInAction(() => {
        const patch: {
          messages?: readonly ShellMessage[];
          pendingMessage: null;
          streamingMessage: null;
          sendError: string | null;
          failedSubmission: SubmissionPayload | null;
          restoredFailure: boolean;
        } = {
          pendingMessage: null,
          streamingMessage: null,
          sendError: null,
          failedSubmission: null,
          restoredFailure: false,
        };
        if (reply !== undefined) {
          const messages = this.entryFor(id).messages;
          const withLearner = [...messages, pending.learnerMessage];
          const stream = pending.stream;
          const streamed =
            stream.hasContent || stream.messageId !== null || stream.reasoning.length > 0;
          const assistantMessage: ShellMessage = {
            id: stream.messageId ?? this.nextMessageId(withLearner),
            role: 'assistant',
            text: reply.text,
            ...(stream.reasoning.length > 0 ? { reasoning: stream.reasoning } : {}),
            ...(streamed ? { status: 'completed' as const } : {}),
          };
          patch.messages = [...withLearner, assistantMessage];
        }
        this.patchSession(id, patch);
      });
    } catch (error) {
      if (!this.isCurrentSend(id, pending.controller)) return;
      outcome = 'failure';
      this.recordSendFailure(id, pending, error);
    } finally {
      this.finishPendingSend(id, pending, outcome === 'success');
    }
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
      stream.messageId = this.nextMessageId(this.entryFor(id).messages);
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
    if (!hasContent) return null;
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
