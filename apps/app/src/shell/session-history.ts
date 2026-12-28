import type { ChatSessionSummary } from '@ophinion/protocol/llm';
import type { ModelSelection, ShellMessage } from '@ophinion/ui';
import type { WorkspaceReply } from './workspace-source';

let sequence = 0;

/** Route-safe, independent across windows, including runtimes without randomUUID. */
export function chatId(prefix: 'session' | 'message' | 'turn' | 'concept' | 'operation'): string {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
  const words = new Uint32Array(4);
  if (crypto?.getRandomValues) crypto.getRandomValues(words);
  else {
    // eslint-disable-next-line sonarjs/pseudo-random -- public row ids, not secrets; only on runtimes without Web Crypto.
    for (let i = 0; i < words.length; i++) words[i] = Math.random() * 2 ** 32;
  }
  return `${prefix}-${Date.now().toString(36)}-${++sequence}-${words.join('-')}`;
}

export function savedSelection(summary: ChatSessionSummary): ModelSelection {
  const { modelId, reasoningLevel } = summary;
  if (modelId === undefined) return {};
  return reasoningLevel === undefined ? { modelId } : { modelId, reasoningLevel };
}

export function missingSession(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'not_found'
  );
}

/** Local replies and sync can arrive in either order. Sync owns already committed rows. */
export function appendReply(
  messages: readonly ShellMessage[],
  learner: ShellMessage,
  assistantId: string,
  reply: WorkspaceReply,
  reasoning: string,
  streamed: boolean,
): readonly ShellMessage[] {
  const id = reply.assistantMessageId ?? assistantId;
  if (messages.some((message) => message.id === id)) return messages;
  const learnerId = reply.learnerMessageId ?? learner.id;
  const result = [...messages];
  if (!messages.some((message) => message.id === learnerId)) {
    result.push(learnerId === learner.id ? learner : { ...learner, id: learnerId });
  }
  result.push({
    id,
    role: 'assistant',
    text: reply.text,
    ...(reasoning ? { reasoning } : {}),
    ...(streamed ? { status: 'completed' as const } : {}),
    ...(reply.stopped ? { status: 'stopped' as const } : {}),
  });
  return result;
}

/** A live delivery supersedes a pending read, including a late failure of that read. */
export class HistoryWatch<T> {
  revision = 0;
  private release?: () => void;

  constructor(private readonly deliver: (value: T | null, error?: unknown) => void) {}

  subscribe(open: (listener: (value: T | null, error?: unknown) => void) => () => void): void {
    const release = open((value, error) => {
      if (this.closed || (value === null && error === undefined)) return;
      this.revision++;
      this.deliver(value, error);
    });
    if (this.closed) release();
    else this.release = release;
  }

  private closed = false;

  close(): void {
    this.closed = true;
    this.revision++;
    this.release?.();
  }
}
