// New file (not derived from Paseo): app-local MobX shell model with per-session state.

import {
  EMPTY_SHELL_REGISTRY,
  closeContext as closeRegistryContext,
  registerDestination as registerRegistryDestination,
  removeDestination as removeRegistryDestination,
  requestContext as requestRegistryContext,
  safeModelReason,
  selectDestination as selectRegistryDestination,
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
import { UnavailableWorkspaceSource, type WorkspaceSource } from './workspace-source';

export type SessionsStatus = 'idle' | 'loading' | 'ready' | 'error';
export type SessionLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export const SHELL_SESSIONS_ERROR =
  'Session history could not be loaded. Check the connection and try again.';
export const SHELL_SESSION_ERROR = 'This session could not be loaded. Try again.';
export const SHELL_SEND_ERROR =
  'The message could not be sent. Check the connection and try again.';
export const SHELL_NO_SESSION_REASON = 'Start or select a session before sending.';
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

interface SessionEntry {
  readonly messages: readonly ShellMessage[];
  readonly status: SessionLoadStatus;
  readonly error: string | null;
  readonly sendError: string | null;
  readonly busy: boolean;
}

const NEW_SESSION_TITLE = 'New session';
const EMPTY_MESSAGES: readonly ShellMessage[] = [];
const EMPTY_SELECTION: ModelSelection = {};
const EMPTY_ENTRY: SessionEntry = {
  messages: EMPTY_MESSAGES,
  status: 'idle',
  error: null,
  sendError: null,
  busy: false,
};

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
  private readonly drafts = observable.map<string, string>();
  private readonly sessionData = observable.map<string, SessionEntry>(undefined, { deep: false });
  modelCatalog: readonly ModelOption[] = [];
  private readonly modelSelections = observable.map<string, ModelSelection>(undefined, {
    deep: false,
  });
  modelMenuRequest = 0;
  registry: ShellRegistryState = EMPTY_SHELL_REGISTRY;
  desktopStatus: DesktopShellStatus = DESKTOP_UNAVAILABLE_STATUS;

  private readonly source: WorkspaceSource;
  private readonly localSessionIds = new Set<string>();
  private readonly sendControllers = new Map<string, AbortController>();
  private localSessionCounter = 0;
  private disposed = false;

  constructor(source: WorkspaceSource = new UnavailableWorkspaceSource()) {
    this.source = source;
    makeObservable(this, {
      sidebarOpen: observableRef,
      search: observableRef,
      sessions: observableRef,
      sessionsStatus: observableRef,
      sessionsError: observableRef,
      activeSessionId: observableRef,
      modelCatalog: observableRef,
      modelMenuRequest: observableRef,
      registry: observableRef,
      desktopStatus: observableRef,
      sidebarSessions: computed,
      activeDraft: computed,
      activeSessionTitle: computed,
      activeSessionMessages: computed,
      activeSessionStatus: computed,
      activeSessionError: computed,
      activeSendError: computed,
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
      setDraft: actionBound,
      updateDraft: actionBound,
      send: actionBound,
      stop: actionBound,
      updateModelCatalog: actionBound,
      selectModel: actionBound,
      registerDestination: actionBound,
      selectDestination: actionBound,
      removeDestination: actionBound,
      requestContext: actionBound,
      closeContext: actionBound,
      requestModelSelection: actionBound,
      dispose: actionBound,
    });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get sidebarSessions(): readonly ShellSessionSummary[] {
    return this.sessions.map((session) =>
      this.sessionData.get(session.id)?.busy ? { ...session, busy: true } : session,
    );
  }

  get activeDraft(): string {
    return this.activeSessionId === null ? '' : this.draftFor(this.activeSessionId);
  }

  get activeSessionTitle(): string | null {
    const id = this.activeSessionId;
    return id === null ? null : (this.sessions.find((item) => item.id === id)?.title ?? null);
  }

  get activeSessionMessages(): readonly ShellMessage[] {
    const id = this.activeSessionId;
    return id === null ? EMPTY_MESSAGES : (this.sessionData.get(id)?.messages ?? EMPTY_MESSAGES);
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
    return id === null ? EMPTY_SELECTION : this.modelSelectionFor(id);
  }

  get usableModel(): ModelOption | null {
    const id = this.activeSessionId;
    return id === null ? null : this.usableModelFor(id);
  }

  get modelUnavailableReason(): string | null {
    const id = this.activeSessionId;
    return id === null ? SHELL_NO_SESSION_REASON : this.modelReason(id);
  }

  get sendDisabledReason(): string | null {
    const id = this.activeSessionId;
    if (id === null) return SHELL_NO_SESSION_REASON;
    if (this.isBusy(id)) return SHELL_BUSY_REASON;
    const modelReason = this.modelReason(id);
    if (modelReason !== null) return modelReason;
    return this.draftFor(id).trim().length === 0 ? SHELL_EMPTY_DRAFT_REASON : null;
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
      runInAction(() => {
        this.patchSession(id, {
          messages: session.messages,
          status: 'ready',
          error: null,
        });
        this.upsertSummary(id, session.title);
      });
    } catch {
      if (this.disposed) return;
      runInAction(() => {
        this.patchSession(id, { status: 'error', error: SHELL_SESSION_ERROR });
      });
    }
  }

  newSession(): string {
    let id: string;
    do {
      this.localSessionCounter += 1;
      id = `local-session-${this.localSessionCounter}`;
    } while (this.sessions.some((session) => session.id === id));
    this.localSessionIds.add(id);
    this.sessions = [{ id, title: NEW_SESSION_TITLE, busy: false }, ...this.sessions];
    this.patchSession(id, { status: 'ready', busy: false });
    this.activeSessionId = id;
    return id;
  }

  draftFor(sessionId: string): string {
    return this.drafts.get(sessionId) ?? '';
  }

  setDraft(sessionId: string, text: string): void {
    if (text.length === 0) this.drafts.delete(sessionId);
    else this.drafts.set(sessionId, text);
  }

  updateDraft(text: string): void {
    if (this.activeSessionId !== null) this.setDraft(this.activeSessionId, text);
  }

  messagesFor(sessionId: string): readonly ShellMessage[] {
    return this.entryFor(sessionId).messages;
  }

  isBusy(sessionId: string): boolean {
    if (this.entryFor(sessionId).busy) return true;
    return this.sessions.some((session) => session.id === sessionId && session.busy === true);
  }

  async send(): Promise<void> {
    const id = this.activeSessionId;
    const model = this.usableModel;
    if (this.disposed || id === null || !model || !this.canSend) return;
    const content = this.activeDraft;
    const level = this.activeModelSelection.reasoningLevel;
    const levels = model.reasoningLevels;
    const reasoningLevel = level && levels?.includes(level) ? level : levels?.[0];
    this.setDraft(id, '');

    const controller = new AbortController();
    this.sendControllers.set(id, controller);
    this.patchSession(id, { busy: true, sendError: null });
    try {
      await this.source.sendMessage(
        id,
        content,
        { modelId: model.id, reasoningLevel },
        controller.signal,
      );
    } catch {
      if (this.disposed || controller.signal.aborted) return;
      if (this.sendControllers.get(id) !== controller) return;
      runInAction(() => {
        this.patchSession(id, { sendError: SHELL_SEND_ERROR });
        if (!this.drafts.has(id)) this.setDraft(id, content);
      });
    } finally {
      if (!this.disposed && this.sendControllers.get(id) === controller) {
        this.sendControllers.delete(id);
        runInAction(() => {
          this.patchSession(id, { busy: false });
        });
      }
    }
  }

  stop(sessionId?: string): void {
    const id = sessionId ?? this.activeSessionId;
    if (id === null) return;
    const controller = this.sendControllers.get(id);
    if (!controller) return;
    this.sendControllers.delete(id);
    this.patchSession(id, { busy: false });
    controller.abort();
  }

  modelSelectionFor(sessionId: string): ModelSelection {
    return this.modelSelections.get(sessionId) ?? this.defaultModelSelection;
  }

  usableModelFor(sessionId: string): ModelOption | null {
    if (this.modelCatalog.length === 0) return null;
    const selection = this.modelSelectionFor(sessionId);
    if (selection.modelId === undefined) return null;
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    return option?.status === 'ready' ? option : null;
  }

  updateModelCatalog(options: readonly ModelOption[]): void {
    this.modelCatalog = options;
  }

  selectModel(sessionId: string, selection: ModelSelection): void {
    if (selection.modelId === undefined) {
      this.modelSelections.delete(sessionId);
      return;
    }
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    const level =
      selection.reasoningLevel !== undefined &&
      option?.reasoningLevels?.includes(selection.reasoningLevel) === true
        ? selection.reasoningLevel
        : undefined;
    this.modelSelections.set(
      sessionId,
      level === undefined
        ? { modelId: selection.modelId }
        : { modelId: selection.modelId, reasoningLevel: level },
    );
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
    for (const [id, controller] of this.sendControllers) {
      this.patchSession(id, { busy: false });
      controller.abort();
    }
    this.sendControllers.clear();
  }

  private entryFor(id: string): SessionEntry {
    return this.sessionData.get(id) ?? EMPTY_ENTRY;
  }

  private patchSession(id: string, patch: Partial<SessionEntry>): void {
    this.sessionData.set(id, { ...this.entryFor(id), ...patch });
  }

  private upsertSummary(id: string, title: string): void {
    const exists = this.sessions.some((item) => item.id === id);
    this.sessions = exists
      ? this.sessions.map((item) => (item.id === id ? { ...item, title } : item))
      : [{ id, title, busy: false }, ...this.sessions];
  }

  private modelReason(sessionId: string): string | null {
    if (this.modelCatalog.length === 0) return SHELL_NO_MODEL_REASON;
    const selection = this.modelSelectionFor(sessionId);
    if (selection.modelId === undefined) return SHELL_NO_USABLE_MODEL_REASON;
    const option = this.modelCatalog.find((item) => item.id === selection.modelId);
    if (!option) return SHELL_MODEL_NOT_CONFIGURED_REASON;
    if (option.status === 'ready') return null;
    return safeModelReason(option.unavailableReason, SHELL_MODEL_UNAVAILABLE_REASON);
  }
}
