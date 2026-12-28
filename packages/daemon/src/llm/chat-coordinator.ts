import {
  TutorProgramSchema,
  type ChatSessionFork,
  type ChatSessionsEvent,
  type ChatSessionsSnapshot,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ChatStudyMessage,
  type ChatTranscriptEvent,
  type ChatTranscriptSnapshot,
  type ChatTurn,
  type StudyStep,
  type TaskMessage,
  type TaskRecord,
  type TutorEffect,
  type TutorProgram,
} from '@ophinion/protocol/llm';
import { LLM_SETTINGS_STRING_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import {
  ChatStoreError,
  type ChatSessionStore,
  type CommitInput,
  type CommitResult,
} from './chat-store.js';
import type { TaskStore } from './task-store.js';
import type { TaskContentService } from './task-content.js';
import { aggregateTaskUsage } from './usage.js';

type Listener = (event: ChatSessionsEvent, transcript?: ChatTranscriptEvent) => void;

export interface TutorCommitResult {
  effect: TutorEffect;
  step?: StudyStep;
}

type TutorCommitResolver = (record: TaskRecord, chat: ChatTurn) => TutorCommitResult | undefined;

export class ChatSessionCoordinator {
  private readonly listeners = new Set<Listener>();
  // The WAL owns accepted tasks. These holds bridge asynchronous admission only.
  private readonly holds = new Set<string>();
  private readonly stopping = new Map<string, { text: string; claimed: boolean }>();
  private readonly committed = new WeakSet<TaskRecord>();
  private readonly studyBusy = new Set<string>();
  private readonly studyQueues = new Map<string, Promise<void>>();
  private beforeRead: (() => void) | undefined;
  private studyPendingCheck: ((id: string) => boolean) | undefined;
  private tutorResolver: TutorCommitResolver | undefined;
  private programReader: ((sessionId: string) => TutorProgram | undefined) | undefined;
  private closing = false;

  constructor(
    private readonly store: ChatSessionStore,
    private readonly tasks: TaskStore,
    readonly taskContent: TaskContentService,
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(event: ChatSessionsEvent, transcript?: ChatTranscriptEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event, transcript);
      } catch {
        // A failed delivery must not turn a committed transaction or later sync into a failure.
        console.error('[ophinion/daemon] Chat subscription failed');
      }
    }
  }

  private taskBusy(id: string): boolean {
    return this.holds.has(id) || this.tasks.isChatSessionActive(id);
  }

  private busy(id: string): boolean {
    return this.taskBusy(id) || this.studyBusy.has(id);
  }

  private assertIdle(id: string): void {
    if (this.busy(id)) throw new ChatStoreError('conflict', 'This chat session is busy.');
    if (this.studyPendingCheck?.(id) === true) {
      throw new ChatStoreError('conflict', 'This chat session has an unresolved study result.');
    }
  }

  /** Runs one study transition at a time per session while blocking turns, forks and deletion. */
  async withStudyLock<T>(id: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.studyQueues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.studyQueues.set(id, tail);
    await previous;
    try {
      if (this.closing) throw new ChatStoreError('conflict', 'Chat service is shutting down.');
      if (this.taskBusy(id)) throw new ChatStoreError('conflict', 'This chat session is busy.');
      this.studyBusy.add(id);
      try {
        return await task();
      } finally {
        this.studyBusy.delete(id);
      }
    } finally {
      release();
      if (this.studyQueues.get(id) === tail) this.studyQueues.delete(id);
    }
  }

  /** True while a study transition is queued or running for the session. */
  isStudyLocked(id: string): boolean {
    return this.studyBusy.has(id) || this.studyQueues.has(id);
  }

  /** Installs a synchronous receipt-reconciliation pass run before snapshot reads. */
  setStudyReconciler(reconcile: (() => void) | undefined): void {
    this.beforeRead = reconcile;
  }

  /** Blocks conflicting session edits while one study projection remains unresolved. */
  setStudyPendingCheck(check: ((id: string) => boolean) | undefined): void {
    this.studyPendingCheck = check;
  }

  /** Resolves one validated tutor effect from durable task metadata at terminal commit. */
  setTutorCommitResolver(resolver: TutorCommitResolver | undefined): void {
    this.tutorResolver = resolver;
  }

  /** Supplies the latest durable program lifecycle projection for transcript reads. */
  setProgramReader(reader: ((sessionId: string) => TutorProgram | undefined) | undefined): void {
    this.programReader = reader;
  }

  private redactGoal(goal: string | undefined): string | undefined {
    if (goal === undefined) return undefined;
    const redacted = this.taskContent.redactText(goal).slice(0, LLM_SETTINGS_STRING_MAX_LENGTH);
    const last = redacted.charCodeAt(redacted.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? redacted.slice(0, -1) : redacted;
  }

  private publishBusy(id: string): void {
    if (!this.listeners.size) return;
    const session = this.store.get(id);
    if (session) {
      session.busy = this.taskBusy(id);
      this.publish({ kind: 'upsert', session });
    }
  }

  list(page?: SyncPageRequest): ChatSessionsSnapshot {
    this.beforeRead?.();
    const snapshot = this.store.list(page);
    for (const session of snapshot.sessions) session.busy = this.taskBusy(session.id);
    return snapshot;
  }

  private readProgram(id: string): TutorProgram | undefined {
    if (!this.programReader) return undefined;
    try {
      const program = this.programReader(id);
      if (
        program !== undefined &&
        program.sessionId === id &&
        TutorProgramSchema.safeParse(program).success
      )
        return program;
    } catch {
      // A missing program projection must not make the chat transcript unavailable.
      console.error('[ophinion/daemon] Tutor program projection failed');
    }
    return undefined;
  }

  transcript(id: string, page?: SyncPageRequest): ChatTranscriptSnapshot {
    this.beforeRead?.();
    const program = this.readProgram(id);
    const snapshot = this.store.transcript(id, page, program);
    snapshot.session.busy = this.taskBusy(id);
    return snapshot;
  }

  /** Publishes one durable study projection to session and transcript subscribers. */
  publishStudy(saved: { session: ChatSessionSummary; message: ChatStudyMessage }): void {
    saved.session.busy = this.taskBusy(saved.session.id);
    this.publish(
      { kind: 'upsert', session: saved.session },
      { kind: 'study', session: saved.session, message: saved.message },
    );
  }

  /** Publishes one durable program lifecycle projection to session and transcript subscribers. */
  publishProgram(program: TutorProgram): void {
    const parsed = TutorProgramSchema.safeParse(program);
    if (!parsed.success) throw new ChatStoreError('invalid_request', 'Invalid tutor program.');
    const session = this.store.get(parsed.data.sessionId);
    if (!session) return;
    session.busy = this.taskBusy(parsed.data.sessionId);
    this.publish({ kind: 'upsert', session }, { kind: 'program', session, program: parsed.data });
  }

  update(args: ChatSessionUpdate): ChatSessionSummary {
    this.assertIdle(args.sessionId);
    const goal = this.redactGoal(args.goal ?? undefined);
    const session = this.store.update({
      ...args,
      ...(typeof args.goal === 'string' ? { goal } : {}),
    });
    this.publish({ kind: 'upsert', session });
    return session;
  }

  fork(args: ChatSessionFork): ChatSessionSummary {
    this.assertIdle(args.sessionId);
    const session = this.store.fork(args);
    this.publish({ kind: 'upsert', session });
    return session;
  }

  delete(sessionId: string): { sessionId: string } {
    this.assertIdle(sessionId);
    if (this.store.delete(sessionId)) {
      const event = { kind: 'remove' as const, sessionId };
      this.publish(event, event);
    }
    return { sessionId };
  }

  /** Redact once before durable task or session text; original request hashing stays unchanged. */
  forStorage(chat: ChatTurn, learner: TaskMessage): { chat: ChatTurn; message: TaskMessage } {
    const goal = this.redactGoal(chat.goal);
    return {
      chat: goal === undefined ? chat : { ...chat, goal },
      message: { role: 'user', content: this.taskContent.redactText(learner.content) },
    };
  }

  reserve(chat: ChatTurn): void {
    this.assertIdle(chat.sessionId);
    this.store.assertTurnAvailable(chat);
    this.holds.add(chat.sessionId);
    try {
      this.publishBusy(chat.sessionId);
    } catch (error) {
      this.holds.delete(chat.sessionId);
      throw error;
    }
  }

  /** Claims the bound saved answer before dispatching a response turn. */
  claimTutorResponse(chat: ChatTurn): void {
    this.store.claimTutorResponse(chat);
  }

  release(id: string): void {
    if (this.holds.delete(id) && !this.busy(id)) this.publishBusy(id);
  }

  settled(taskId: string, chat: ChatTurn): void {
    this.stopping.delete(taskId);
    if (!this.busy(chat.sessionId)) this.publishBusy(chat.sessionId);
  }

  /** Only the learner message goes into the task WAL; both provider paths use this local view. */
  forDispatch(record: TaskRecord, chat: ChatTurn): TaskRecord {
    const learner = record.request.messages[0]!;
    const messages = chat.create ? [] : this.store.history(chat.sessionId);
    messages.push({ role: 'user', content: learner.content });
    return { ...record, request: { ...record.request, messages } };
  }

  private resolveTutorCommit(record: TaskRecord, chat: ChatTurn): TutorCommitResult | undefined {
    if (!this.tutorResolver) return undefined;
    try {
      const resolved = this.tutorResolver(record, chat);
      if (resolved === undefined) return undefined;
      if (chat.tutor === undefined) return undefined;
      if (
        typeof resolved !== 'object' ||
        resolved === null ||
        typeof resolved.effect !== 'object' ||
        resolved.effect === null
      ) {
        console.error('[ophinion/daemon] Tutor commit returned an invalid effect');
        return undefined;
      }
      return resolved;
    } catch {
      console.error('[ophinion/daemon] Tutor commit resolver failed');
      return undefined;
    }
  }

  private commitTurn(input: CommitInput, tutor: TutorCommitResult | undefined): CommitResult {
    if (tutor === undefined) return this.store.commit(input);
    try {
      return this.store.commit({ ...input, tutor });
    } catch (error) {
      if (!(error instanceof ChatStoreError) || error.code === 'internal') throw error;
      console.error('[ophinion/daemon] Tutor effect was not committed');
      return this.store.commit(input);
    }
  }

  private publishCommittedTurn(saved: CommitResult): void {
    if (!saved.inserted) return;
    const { session, messages } = saved;
    session.busy = this.taskBusy(session.id);
    this.publish({ kind: 'upsert', session }, { kind: 'append', session, messages });
    if (saved.study) this.publishStudy(saved.study);
  }

  // Runs inside the queue's serialized terminal write, including degraded-storage replay.
  // The record is the durable learner-only request, not the expanded provider view.
  commitTerminal(record: TaskRecord, chat: ChatTurn): void {
    if (this.committed.has(record)) return;
    const stop = this.stopping.get(record.id);
    const stopped = record.status === 'cancelled' && stop?.claimed === true;
    if (record.status !== 'succeeded' && !stopped) return;
    const usage = record.result?.usage;
    const stored = this.forStorage(chat, record.request.messages[0]!);
    const input: CommitInput = {
      chat: stored.chat,
      learnerText: stored.message.content,
      assistantText: stopped ? this.taskContent.redactText(stop.text) : record.result!.text,
      stopped,
      reasoningLevel: record.request.route?.reasoningLevel,
      contextUsedTokens: usage?.totalTokens ?? usage?.inputTokens ?? undefined,
    };
    const prior = stopped ? undefined : this.store.committedTurn(chat);
    const tutor =
      prior === undefined && !stopped ? this.resolveTutorCommit(record, chat) : undefined;
    const saved = this.commitTurn(input, tutor);
    // Only the queue's private terminal candidate is mutable. Match the durable truncation
    // marker in both the task log and getTask, including replay after a failed log write.
    if (usage) record.result = { text: saved.messages[1]!.text, usage };
    this.committed.add(record);
    this.publishCommittedTurn(saved);
  }

  /** Only the first cancellation claimant can associate a partial with the terminal write. */
  claimCancellation(taskId: string): void {
    const stop = this.stopping.get(taskId);
    if (stop) stop.claimed = true;
  }

  /** Called only by the authorized learner Stop command, never by ordinary cancellation. */
  async stop(taskId: string, cancel: () => Promise<boolean>): Promise<boolean> {
    const record = this.tasks.get(taskId);
    const chat = record?.request.chat;
    if (!record || !chat) throw new ChatStoreError('not_found', 'Chat task not found.');
    if (this.closing || record.finishedAt || this.stopping.has(taskId)) return false;
    const text = this.taskContent.assistantText(taskId);
    if (text.trim().length === 0) return cancel();
    const stop = { text, claimed: false };
    this.stopping.set(taskId, stop);
    try {
      return await cancel();
    } finally {
      // A claimed but unconfirmed write is still owned by the queue's storage recovery.
      if (!stop.claimed) this.stopping.delete(taskId);
    }
  }

  /** Recover the SQL winner before retry policy can repeat an already committed provider call. */
  recovered(record: TaskRecord, chat: ChatTurn): TaskRecord | undefined {
    const messages = this.store.committedTurn(chat);
    if (!messages) return undefined;
    const assistant = messages[1]!;
    const stopped = assistant.status === 'stopped';
    const terminal: TaskRecord = {
      ...record,
      status: stopped ? 'cancelled' : 'succeeded',
      finishedAt: assistant.createdAt,
      nextAttemptAt: null,
      result: stopped
        ? null
        : { text: assistant.text, usage: record.usage ?? aggregateTaskUsage([]) },
      error: stopped
        ? { code: 'llm_cancelled', message: 'Task was cancelled', retryable: false }
        : null,
    };
    this.committed.add(terminal);
    return terminal;
  }

  shutdown(): void {
    this.closing = true;
    this.stopping.clear();
    this.beforeRead = undefined;
    this.studyPendingCheck = undefined;
    this.tutorResolver = undefined;
    this.programReader = undefined;
    this.listeners.clear();
  }
}
