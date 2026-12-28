// One transient client binding per mounted history partition. Keep shell listeners across hosts,
// never snapshots: the client stream owns paging, catch-up and deduplication.
import { LlmSettingsError, SyncRpcError, type ChatHistoryStream } from '@ophinion/client/llm';
import type { ChatTranscriptSnapshot } from '@ophinion/protocol/llm';
import {
  WORKSPACE_BUSY_REASON,
  WorkspaceSendError,
  type WorkspaceSession,
} from '../shell/workspace-source';
import type { ChatHistoryConnection } from './connection';

export function workspaceSession({
  session,
  messages,
  activeStep,
  program,
  hasOlder,
}: ChatTranscriptSnapshot): WorkspaceSession {
  return {
    id: session.id,
    title: session.title,
    summary: session,
    messages,
    ...(activeStep !== undefined ? { activeStep } : {}),
    ...(program !== undefined ? { program } : {}),
    hasOlder,
    ...(session.contextUsedTokens !== undefined
      ? { contextUsedTokens: session.contextUsedTokens }
      : {}),
  };
}

export function historyFailure(error?: unknown): Error {
  const envelope =
    error instanceof LlmSettingsError || error instanceof SyncRpcError ? error.envelope : error;
  const code =
    typeof envelope === 'object' && envelope !== null && 'code' in envelope
      ? envelope.code
      : undefined;
  if (code === 'conflict') return new WorkspaceSendError('busy', WORKSPACE_BUSY_REASON);
  if (code === 'not_found') {
    return Object.assign(new Error('This saved session was not found.'), { code });
  }
  return new Error('Saved chat history is unavailable. Check the connection and try again.');
}

type HistoryListener<T> = (state: T | null, error?: unknown) => void;

export class HistoryBinding<T> {
  private stream: ChatHistoryStream<T> | null = null;
  private readonly listeners = new Set<HistoryListener<T>>();

  constructor(private readonly open: (connection: ChatHistoryConnection) => ChatHistoryStream<T>) {}

  get observed(): boolean {
    return this.listeners.size > 0;
  }

  subscribe(connection: ChatHistoryConnection | null, listener: HistoryListener<T>): () => void {
    this.listeners.add(listener);
    if (!this.stream) this.rebind(connection);
    return () => {
      this.listeners.delete(listener);
      if (!this.observed) this.close();
    };
  }

  rebind(connection: ChatHistoryConnection | null): void {
    this.close();
    if (!this.observed) return;
    try {
      this.mount(connection);
    } catch (error) {
      this.notify(null, historyFailure(error));
    }
  }

  async read(connection: ChatHistoryConnection | null, older: boolean): Promise<T> {
    try {
      const stream = this.mount(connection);
      const state = await (older ? stream.loadOlder() : stream.load());
      if (stream !== this.stream) throw historyFailure();
      return state;
    } catch (error) {
      throw historyFailure(error);
    }
  }

  close(): void {
    const stream = this.stream;
    this.stream = null;
    stream?.close();
  }

  private mount(connection: ChatHistoryConnection | null): ChatHistoryStream<T> {
    if (!connection) throw historyFailure();
    if (this.stream) return this.stream;
    const stream = this.open(connection);
    this.stream = stream;
    try {
      stream.subscribe((state, error) => {
        if (this.stream !== stream) return;
        this.notify(state, error === undefined ? undefined : historyFailure(error));
      });
    } catch (error) {
      this.close();
      throw error;
    }
    return stream;
  }

  private notify(state: T | null, error?: unknown): void {
    for (const listener of this.listeners) listener(state, error);
  }
}
