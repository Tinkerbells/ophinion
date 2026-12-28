// Client live bindings over the paged `llm.chatSessions` and `llm.chatTranscript` sync streams.
// Partitions are transient: the daemon is the source of truth and no transcript cache is kept.

import { LLM_ID_MAX_LENGTH, llmSyncResources } from '@ophinion/protocol/llm';
import type {
  ChatMessage,
  ChatSessionSummary,
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatStudyMessage,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  StudyStep,
} from '@ophinion/protocol/llm';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import {
  SyncRpcError,
  type SyncedStoreRegistry,
  type SyncReducer,
  type SyncStore,
} from '../sync/index.js';
import {
  parseChatSessionsEvent,
  parseChatSessionsSnapshot,
  parseChatTranscriptEvent,
  parseChatTranscriptSnapshot,
} from './validation.js';

export interface ChatHistoryReducerOptions {
  /** Reports a malformed live frame without interrupting the subscription. */
  readonly onMalformed?: (error: unknown) => void;
}

export type ChatSessionsReducer = SyncReducer<
  ChatSessionsSnapshot,
  ChatSessionsEvent,
  ChatSessionsEvent,
  ChatSessionsSnapshot
>;

export interface ChatTranscriptState {
  readonly snapshot: ChatTranscriptSnapshot | null;
  readonly removedSessionId: string | null;
  /** Study revisions received before their original card sequence was paged in. */
  readonly pendingStudyMessages: ReadonlyMap<string, ChatStudyMessage>;
}

export type ChatTranscriptReducer = SyncReducer<
  ChatTranscriptSnapshot,
  ChatTranscriptEvent,
  ChatTranscriptEvent,
  ChatTranscriptState
>;

function compareChatSessions(left: ChatSessionSummary, right: ChatSessionSummary): number {
  const activityDiff = Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt);
  if (activityDiff !== 0) return activityDiff;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function mergeChatSessions(
  base: readonly ChatSessionSummary[],
  incoming: readonly ChatSessionSummary[],
  preferIncoming: boolean,
): ChatSessionSummary[] {
  const byId = new Map<string, ChatSessionSummary>();
  for (const session of base) byId.set(session.id, session);
  for (const session of incoming) {
    if (preferIncoming || !byId.has(session.id)) byId.set(session.id, session);
  }
  return Array.from(byId.values()).sort(compareChatSessions);
}

function mergeTruncated(
  left: boolean | undefined,
  right: boolean | undefined,
): { truncated?: boolean } {
  if (left === undefined && right === undefined) return {};
  return { truncated: left === true || right === true };
}

function normalizeSessionsSnapshot(snapshot: ChatSessionsSnapshot): ChatSessionsSnapshot {
  return {
    sessions: mergeChatSessions([], snapshot.sessions, true),
    hasOlder: snapshot.hasOlder,
    ...(snapshot.truncated !== undefined ? { truncated: snapshot.truncated } : {}),
  };
}

function applySessionsEvent(
  state: ChatSessionsSnapshot,
  event: ChatSessionsEvent,
): ChatSessionsSnapshot {
  if (event.kind === 'remove') {
    if (!state.sessions.some((session) => session.id === event.sessionId)) return state;
    return {
      ...state,
      sessions: state.sessions.filter((session) => session.id !== event.sessionId),
    };
  }
  return {
    ...state,
    sessions: mergeChatSessions(state.sessions, [event.session], true),
  };
}

/** Reducer folding chat session snapshots, older pages and live events in activity order. */
export function createChatSessionsReducer(
  options: ChatHistoryReducerOptions = {},
): ChatSessionsReducer {
  return {
    applySnapshot: (snapshot) => normalizeSessionsSnapshot(parseChatSessionsSnapshot(snapshot)),
    applyDelta: (state, event) => applySessionsEvent(state, parseChatSessionsEvent(event)),
    applyLive: (state, event) => {
      let parsed: ChatSessionsEvent;
      try {
        parsed = parseChatSessionsEvent(event);
      } catch (error) {
        options.onMalformed?.(error);
        return state;
      }
      return applySessionsEvent(state, parsed);
    },
    applyOlderPage: (state, page) => {
      const parsed = parseChatSessionsSnapshot(page);
      return {
        sessions: mergeChatSessions(state.sessions, parsed.sessions, false),
        hasOlder: parsed.hasOlder,
        ...mergeTruncated(state.truncated, parsed.truncated),
      };
    },
  };
}

function mergeChatMessages(
  base: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of base) byId.set(message.id, message);
  for (const message of incoming) {
    if (!byId.has(message.id)) byId.set(message.id, message);
  }
  return Array.from(byId.values()).sort((left, right) => left.seq - right.seq);
}

function appendChatMessages(
  base: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): ChatMessage[] {
  if (incoming.length === 0) return base as ChatMessage[];
  if (base.length === 0) {
    if (incoming.every((message, index) => index === 0 || message.seq > incoming[index - 1]!.seq)) {
      return incoming.slice();
    }
    return mergeChatMessages([], incoming);
  }
  let previousSeq = base[base.length - 1]!.seq;
  let ordered = true;
  for (const message of incoming) {
    if (message.seq <= previousSeq) {
      ordered = false;
      break;
    }
    previousSeq = message.seq;
  }
  if (ordered) return base.concat(incoming);
  return mergeChatMessages(base, incoming);
}

function upsertStudyMessage(
  messages: readonly ChatMessage[],
  message: ChatStudyMessage,
): { messages: ChatMessage[]; present: boolean } {
  const index = messages.findIndex((entry) => entry.id === message.id);
  if (index >= 0) {
    if (messages[index] === message) return { messages: messages as ChatMessage[], present: true };
    const next = messages.slice();
    next[index] = message;
    return { messages: next, present: true };
  }
  const last = messages[messages.length - 1];
  if (last === undefined || message.seq > last.seq) {
    return { messages: [...messages, message], present: true };
  }
  return { messages: messages as ChatMessage[], present: false };
}

function freshStudyMessage(message: ChatMessage, step: StudyStep): ChatMessage {
  if (message.role !== 'study') return message;
  return { ...message, step, text: step.title };
}

function normalizeTranscriptSnapshot(snapshot: ChatTranscriptSnapshot): ChatTranscriptSnapshot {
  const activeStep = snapshot.activeStep;
  const messages = mergeChatMessages([], snapshot.messages).map((message) =>
    activeStep !== undefined && message.role === 'study' && message.id === activeStep.id
      ? freshStudyMessage(message, activeStep)
      : message,
  );
  return {
    session: snapshot.session,
    messages,
    ...(activeStep !== undefined ? { activeStep } : {}),
    ...(snapshot.program !== undefined ? { program: snapshot.program } : {}),
    hasOlder: snapshot.hasOlder,
    ...(snapshot.truncated !== undefined ? { truncated: snapshot.truncated } : {}),
  };
}

function resolveActiveStep(
  session: ChatSessionSummary,
  current: StudyStep | undefined,
  updated: StudyStep | undefined,
): StudyStep | undefined {
  if (session.activeStepId === undefined) return undefined;
  if (updated !== undefined && updated.id === session.activeStepId) return updated;
  if (current !== undefined && current.id === session.activeStepId) return current;
  return undefined;
}

function snapshotWithEvent(
  snapshot: ChatTranscriptSnapshot,
  session: ChatSessionSummary,
  messages: ChatMessage[],
  activeStep: StudyStep | undefined,
): ChatTranscriptSnapshot {
  const next: ChatTranscriptSnapshot = { ...snapshot, session, messages };
  if (activeStep === undefined) {
    delete next.activeStep;
  } else {
    next.activeStep = activeStep;
  }
  return next;
}

function applyStudyEvent(
  state: ChatTranscriptState,
  snapshot: ChatTranscriptSnapshot,
  event: Extract<ChatTranscriptEvent, { kind: 'study' }>,
): ChatTranscriptState {
  const activeStep = resolveActiveStep(event.session, snapshot.activeStep, event.message.step);
  const upserted = upsertStudyMessage(snapshot.messages, event.message);
  const pending = new Map(state.pendingStudyMessages);
  if (upserted.present) {
    pending.delete(event.message.id);
  } else {
    pending.set(event.message.id, event.message);
  }
  return {
    snapshot: snapshotWithEvent(snapshot, event.session, upserted.messages, activeStep),
    removedSessionId: null,
    pendingStudyMessages: pending,
  };
}

function applyProgramEvent(
  state: ChatTranscriptState,
  snapshot: ChatTranscriptSnapshot,
  event: Extract<ChatTranscriptEvent, { kind: 'program' }>,
): ChatTranscriptState {
  const activeStep = resolveActiveStep(event.session, snapshot.activeStep, undefined);
  const next = snapshotWithEvent(snapshot, event.session, snapshot.messages, activeStep);
  next.program = event.program;
  return {
    snapshot: next,
    removedSessionId: null,
    pendingStudyMessages: state.pendingStudyMessages,
  };
}

function applyTranscriptEvent(
  state: ChatTranscriptState,
  event: ChatTranscriptEvent,
): ChatTranscriptState {
  if (event.kind === 'remove') {
    if (state.removedSessionId === event.sessionId) return state;
    if (state.snapshot === null || state.snapshot.session.id !== event.sessionId) return state;
    return { snapshot: null, removedSessionId: event.sessionId, pendingStudyMessages: new Map() };
  }
  if (state.removedSessionId !== null || state.snapshot === null) return state;
  if (state.snapshot.session.id !== event.session.id) return state;
  if (event.kind === 'study') return applyStudyEvent(state, state.snapshot, event);
  if (event.kind === 'program') return applyProgramEvent(state, state.snapshot, event);
  const activeStep = resolveActiveStep(event.session, state.snapshot.activeStep, undefined);
  return {
    snapshot: snapshotWithEvent(
      state.snapshot,
      event.session,
      appendChatMessages(state.snapshot.messages, event.messages),
      activeStep,
    ),
    removedSessionId: null,
    pendingStudyMessages: state.pendingStudyMessages,
  };
}

/** Reducer folding committed transcript snapshots, older pages and live events. */
export function createChatTranscriptReducer(
  options: ChatHistoryReducerOptions = {},
): ChatTranscriptReducer {
  return {
    applySnapshot: (snapshot) => ({
      snapshot: normalizeTranscriptSnapshot(parseChatTranscriptSnapshot(snapshot)),
      removedSessionId: null,
      pendingStudyMessages: new Map(),
    }),
    applyDelta: (state, event) => applyTranscriptEvent(state, parseChatTranscriptEvent(event)),
    applyLive: (state, event) => {
      let parsed: ChatTranscriptEvent;
      try {
        parsed = parseChatTranscriptEvent(event);
      } catch (error) {
        options.onMalformed?.(error);
        return state;
      }
      return applyTranscriptEvent(state, parsed);
    },
    applyOlderPage: (state, page) => {
      const parsed = parseChatTranscriptSnapshot(page);
      if (state.removedSessionId !== null) return state;
      if (state.snapshot === null) {
        return {
          snapshot: normalizeTranscriptSnapshot(parsed),
          removedSessionId: null,
          pendingStudyMessages: new Map(),
        };
      }
      if (state.snapshot.session.id !== parsed.session.id) {
        throw new Error('Malformed chat transcript page: session id does not match');
      }
      const activeStep = state.snapshot.activeStep;
      const mergedBase = mergeChatMessages(state.snapshot.messages, parsed.messages);
      const pending = new Map(state.pendingStudyMessages);
      const messages = mergedBase.map((message) => {
        if (message.role !== 'study') return message;
        if (activeStep !== undefined && activeStep.id === message.id) {
          pending.delete(message.id);
          return freshStudyMessage(message, activeStep);
        }
        const fresh = state.pendingStudyMessages.get(message.id);
        if (fresh !== undefined) {
          pending.delete(message.id);
          return fresh;
        }
        return message;
      });
      const program = state.snapshot.program ?? parsed.program;
      return {
        snapshot: {
          session: state.snapshot.session,
          messages,
          ...(activeStep !== undefined ? { activeStep } : {}),
          ...(program !== undefined ? { program } : {}),
          hasOlder: parsed.hasOlder,
          ...mergeTruncated(state.snapshot.truncated, parsed.truncated),
        },
        removedSessionId: null,
        pendingStudyMessages: pending,
      };
    },
  };
}

/** Shared reducer identities so repeated bindings share one partition reducer. */
export const chatSessionsReducer = createChatSessionsReducer();
export const chatTranscriptReducer = createChatTranscriptReducer();

export interface ChatHistoryStream<T> {
  subscribe(listener: (state: T | null, error?: unknown) => void): () => void;
  load(): Promise<T>;
  loadOlder(): Promise<T>;
  close(): void;
}

interface ProjectedHistory<T> {
  readonly value: T | null;
  readonly error?: unknown;
}

interface PendingLoad<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function closedHistoryError(): SyncRpcError {
  return new SyncRpcError({
    code: 'unavailable',
    message: 'Chat history stream is closed',
    retryable: false,
  });
}

function assertChatSessionId(sessionId: string): void {
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > LLM_ID_MAX_LENGTH ||
    sessionId.trim().length === 0
  ) {
    throw new Error('Malformed chat transcript request: sessionId must be a bounded non-empty id');
  }
}

function createChatHistoryStream<TState, T extends { hasOlder: boolean }>(
  store: SyncStore<TState>,
  project: (state: TState) => ProjectedHistory<T>,
): ChatHistoryStream<T> {
  const listeners = new Set<(state: T | null, error?: unknown) => void>();
  const closeRejectors = new Set<(error: unknown) => void>();
  let storeUnsubscribe: (() => void) | null = null;
  let pendingLoad: PendingLoad<T> | null = null;
  let closed = false;
  let hasLast = false;
  let lastValue: T | null = null;
  let lastError: unknown;
  let olderInFlight: Promise<T> | null = null;
  let cachedEnvelope: SyncErrorEnvelope | null = null;
  let cachedError: SyncRpcError | null = null;

  const errorFromEnvelope = (envelope: SyncErrorEnvelope): SyncRpcError => {
    if (cachedEnvelope === envelope && cachedError !== null) return cachedError;
    cachedEnvelope = envelope;
    cachedError = new SyncRpcError(envelope);
    return cachedError;
  };

  const current = (): ProjectedHistory<T> => {
    const snapshot = store.getSnapshot();
    const projected: ProjectedHistory<T> =
      snapshot.data === null ? { value: null } : project(snapshot.data);
    if (projected.error !== undefined) return projected;
    if (snapshot.error !== null) {
      return { value: projected.value, error: errorFromEnvelope(snapshot.error) };
    }
    return projected;
  };

  const deliver = (value: T | null, error: unknown): void => {
    for (const listener of Array.from(listeners)) {
      if (closed) return;
      if (listeners.has(listener)) listener(value, error);
    }
  };

  const settlePendingLoad = (): void => {
    if (pendingLoad === null) return;
    const pending = pendingLoad;
    const snapshot = store.getSnapshot();
    const projected = current();
    if (
      projected.value !== null &&
      projected.error === undefined &&
      (snapshot.status === 'ready' || snapshot.status === 'stale')
    ) {
      pendingLoad = null;
      pending.resolve(projected.value);
      return;
    }
    if (projected.value === null && projected.error !== undefined) {
      pendingLoad = null;
      pending.reject(projected.error);
      return;
    }
    if (snapshot.status === 'error' && snapshot.error !== null) {
      pendingLoad = null;
      pending.reject(errorFromEnvelope(snapshot.error));
    }
  };

  const sync = (): void => {
    const next = current();
    const changed = !hasLast || next.value !== lastValue || next.error !== lastError;
    if (changed) {
      const initialEmpty = !hasLast && next.value === null && next.error === undefined;
      hasLast = true;
      lastValue = next.value;
      lastError = next.error;
      if (!initialEmpty) deliver(next.value, next.error);
    }
    settlePendingLoad();
  };

  const ensureMounted = (): void => {
    if (storeUnsubscribe !== null) return;
    storeUnsubscribe = store.subscribe(sync);
  };

  const raceClose = <R>(operation: Promise<R>): Promise<R> =>
    new Promise<R>((resolve, reject) => {
      let settled = false;
      const rejectOnClose = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      closeRejectors.add(rejectOnClose);
      operation.then(
        (value) => {
          if (settled) return;
          settled = true;
          closeRejectors.delete(rejectOnClose);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          closeRejectors.delete(rejectOnClose);
          reject(error);
        },
      );
    });

  const load = (): Promise<T> => {
    if (closed) return Promise.reject(closedHistoryError());
    if (pendingLoad !== null) return pendingLoad.promise;
    const snapshot = store.getSnapshot();
    const immediate = current();
    if (snapshot.status === 'error' && snapshot.error !== null) {
      // An explicit retry after a previous failure clears the error and subscribes again.
      try {
        ensureMounted();
      } catch (error) {
        return Promise.reject(error);
      }
      store.retry();
    } else if (immediate.value !== null && immediate.error === undefined) {
      return Promise.resolve(immediate.value);
    } else if (immediate.value === null && immediate.error !== undefined) {
      return Promise.reject(immediate.error);
    } else if (snapshot.status === 'ready') {
      return Promise.reject(new Error('Malformed chat history state'));
    } else {
      try {
        ensureMounted();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pendingLoad = { promise, resolve, reject };
    settlePendingLoad();
    return promise;
  };

  const loadOlder = (): Promise<T> => {
    if (closed) return Promise.reject(closedHistoryError());
    if (olderInFlight !== null) return olderInFlight;
    const promise = (async (): Promise<T> => {
      let projected = current();
      if (projected.value === null) {
        if (projected.error !== undefined) throw projected.error;
        await load();
        projected = current();
      }
      if (projected.error !== undefined) throw projected.error;
      const value = projected.value;
      if (value === null) throw closedHistoryError();
      if (!value.hasOlder) return value;
      ensureMounted();
      const operation = raceClose(store.loadOlder()).then(() => {
        if (closed) throw closedHistoryError();
        const next = current();
        if (next.value === null) throw next.error ?? closedHistoryError();
        if (next.error !== undefined) throw next.error;
        return next.value;
      });
      return await operation;
    })();
    olderInFlight = promise;
    void promise.then(
      () => {
        if (olderInFlight === promise) olderInFlight = null;
      },
      () => {
        if (olderInFlight === promise) olderInFlight = null;
      },
    );
    return promise;
  };

  const subscribe = (listener: (state: T | null, error?: unknown) => void): (() => void) => {
    if (closed) return () => {};
    listeners.add(listener);
    try {
      ensureMounted();
    } catch (error) {
      listeners.delete(listener);
      throw error;
    }
    const immediate = current();
    if (immediate.value !== null || immediate.error !== undefined) {
      hasLast = true;
      lastValue = immediate.value;
      lastError = immediate.error;
      listener(immediate.value, immediate.error);
    }
    return () => {
      listeners.delete(listener);
    };
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    const unsubscribe = storeUnsubscribe;
    storeUnsubscribe = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // The registry may already be clearing its partitions.
      }
    }
    listeners.clear();
    const error = closedHistoryError();
    if (pendingLoad !== null) {
      const pending = pendingLoad;
      pendingLoad = null;
      pending.reject(error);
    }
    const rejectors = Array.from(closeRejectors);
    closeRejectors.clear();
    for (const reject of rejectors) reject(error);
  };

  return { subscribe, load, loadOlder, close };
}

/** Opens the transient chat session-list stream over a synced store registry. */
export function openChatSessionsStream(
  registry: SyncedStoreRegistry,
): ChatHistoryStream<ChatSessionsSnapshot> {
  const store = registry.store(
    llmSyncResources.chatSessions,
    {},
    {
      reducer: chatSessionsReducer,
      transient: true,
    },
  );
  return createChatHistoryStream(store, (state) => ({ value: state }));
}

/** Opens the transient transcript stream for one chat session. */
export function openChatTranscriptStream(
  registry: SyncedStoreRegistry,
  sessionId: string,
): ChatHistoryStream<ChatTranscriptSnapshot> {
  assertChatSessionId(sessionId);
  const store = registry.store(
    llmSyncResources.chatTranscript,
    { sessionId },
    {
      reducer: chatTranscriptReducer,
      transient: true,
    },
  );
  const notFound = new SyncRpcError({
    code: 'not_found',
    message: 'Chat session not found',
    retryable: false,
  });
  const mismatch = new Error('Malformed chat transcript snapshot: session id does not match');
  return createChatHistoryStream(store, (state) => {
    if (state.removedSessionId !== null) {
      return state.removedSessionId === sessionId
        ? { value: null, error: notFound }
        : { value: null, error: mismatch };
    }
    if (state.snapshot === null) return { value: null };
    if (state.snapshot.session.id !== sessionId) return { value: null, error: mismatch };
    return { value: state.snapshot };
  });
}
