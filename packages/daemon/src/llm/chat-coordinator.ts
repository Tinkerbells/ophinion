import type {
  ChatSessionFork,
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatSessionSummary,
  ChatSessionUpdate,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTurn,
  TaskMessage,
  TaskRecord,
} from '@ophinion/protocol/llm';
import { LLM_SETTINGS_STRING_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import { ChatStoreError, type ChatSessionStore } from './chat-store.js';
import type { TaskStore } from './task-store.js';
import type { TaskContentService } from './task-content.js';
import { aggregateTaskUsage } from './usage.js';

type Listener = (event: ChatSessionsEvent, transcript?: ChatTranscriptEvent) => void;

export class ChatSessionCoordinator {
  private readonly listeners = new Set<Listener>();
  // The WAL owns accepted tasks. These holds bridge asynchronous admission only.
  private readonly holds = new Set<string>();
  private readonly stopping = new Map<string, { text: string; claimed: boolean }>();
  private readonly committed = new WeakSet<TaskRecord>();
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
    for (const listener of this.listeners) {
      try {
        listener(event, transcript);
      } catch {
        // A broken stream must not turn a committed transaction into a failed task.
        this.listeners.delete(listener);
        console.error('[ophinion/daemon] Chat subscription failed');
      }
    }
  }

  private busy(id: string): boolean {
    return this.holds.has(id) || this.tasks.isChatSessionActive(id);
  }

  private assertIdle(id: string): void {
    if (this.busy(id)) throw new ChatStoreError('conflict', 'This chat session is busy.');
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
      session.busy = this.busy(id);
      this.publish({ kind: 'upsert', session });
    }
  }

  list(page?: SyncPageRequest): ChatSessionsSnapshot {
    const snapshot = this.store.list(page);
    for (const session of snapshot.sessions) session.busy = this.busy(session.id);
    return snapshot;
  }

  transcript(id: string, page?: SyncPageRequest): ChatTranscriptSnapshot {
    const snapshot = this.store.transcript(id, page);
    snapshot.session.busy = this.busy(id);
    return snapshot;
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

  // Runs inside the queue's serialized terminal write, including degraded-storage replay.
  // The record is the durable learner-only request, not the expanded provider view.
  commitTerminal(record: TaskRecord, chat: ChatTurn): void {
    if (this.committed.has(record)) return;
    const stop = this.stopping.get(record.id);
    const stopped = record.status === 'cancelled' && stop?.claimed === true;
    if (record.status !== 'succeeded' && !stopped) return;
    const usage = record.result?.usage;
    const stored = this.forStorage(chat, record.request.messages[0]!);
    const saved = this.store.commit({
      chat: stored.chat,
      learnerText: stored.message.content,
      assistantText: stopped ? this.taskContent.redactText(stop.text) : record.result!.text,
      stopped,
      reasoningLevel: record.request.route?.reasoningLevel,
      contextUsedTokens: usage?.totalTokens ?? usage?.inputTokens ?? undefined,
    });
    // Only the queue's private terminal candidate is mutable. Match the durable truncation
    // marker in both the task log and getTask, including replay after a failed log write.
    if (usage) record.result = { text: saved.messages[1]!.text, usage };
    this.committed.add(record);
    if (saved.inserted) {
      const { session, messages } = saved;
      session.busy = this.busy(session.id);
      this.publish({ kind: 'upsert', session }, { kind: 'append', session, messages });
    }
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
    this.listeners.clear();
  }
}
