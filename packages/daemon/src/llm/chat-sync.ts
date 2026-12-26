import { randomUUID } from 'node:crypto';
import type {
  ChatSessionsEvent,
  ChatSessionsSnapshot,
  ChatSessionsSyncArgs,
  ChatTranscriptEvent,
  ChatTranscriptSnapshot,
  ChatTranscriptSyncArgs,
} from '@ophinion/protocol/llm';
import type {
  SyncCursor,
  SyncPageRequest,
  SyncSnapshotReason,
} from '@ophinion/protocol/sync/descriptor';
import {
  SyncDomainError,
  type SyncBackend,
  type SyncLiveFrame,
  type SyncSequencer,
} from '../sync/index.js';
import type { ChatSessionCoordinator } from './chat-coordinator.js';
import { ChatStoreError } from './chat-store.js';

interface Subscriber<Event> {
  emit(frame: SyncLiveFrame<Event>): void;
  end?: () => void;
}

function historyPage(cursor?: SyncCursor, page?: SyncPageRequest): SyncPageRequest | undefined {
  if (page?.direction === 'after' && (!cursor || page.cursor !== cursor.afterSyncId)) {
    throw new SyncDomainError({
      code: 'invalid_request',
      message: 'Expected a matching sync cursor',
    });
  }
  if (page?.direction === 'before' && page.cursor === undefined) {
    throw new SyncDomainError({ code: 'invalid_request', message: 'Missing page cursor' });
  }
  // SyncPartition sends `after` on reconnect. We retain no delta log: always reset to
  // the latest bounded page. Only explicit history reads use a keyset cursor.
  return cursor ? { direction: 'tail', limit: page?.limit } : page;
}

function snapshotPage<T extends ChatSessionsSnapshot | ChatTranscriptSnapshot>(
  epoch: string,
  headSyncId: number,
  cursor: SyncCursor | undefined,
  page: SyncPageRequest | undefined,
  read: (page?: SyncPageRequest) => T,
) {
  let reason: SyncSnapshotReason | undefined;
  if (!cursor) reason = 'no_cursor';
  else if (cursor.epoch !== epoch) reason = 'epoch_changed';
  else if (cursor.afterSyncId !== headSyncId) reason = 'cursor_expired';

  let snapshot: T;
  try {
    snapshot = read(historyPage(cursor, page));
  } catch (error) {
    if (!(error instanceof ChatStoreError) || error.code === 'internal') throw error;
    throw new SyncDomainError({
      code: error.code,
      message: error.code === 'not_found' ? 'Chat session was not found' : 'Invalid chat page',
    });
  }
  // The keyset for backwards paging is independent of the live delivery watermark.
  let startSyncId: number | undefined;
  if ('sessions' in snapshot) {
    const oldest = snapshot.sessions.at(-1);
    if (oldest) startSyncId = Date.parse(oldest.lastActivityAt);
  } else {
    startSyncId = snapshot.messages[0]?.seq;
  }
  return {
    mode: 'snapshot' as const,
    epoch,
    headSyncId,
    ...(reason && { reason }),
    ...(startSyncId !== undefined && { startSyncId }),
    hasOlder: snapshot.hasOlder,
    snapshot,
  };
}

export function createChatSync(
  chat: Pick<ChatSessionCoordinator, 'list' | 'transcript' | 'subscribe'>,
  sequencer: SyncSequencer,
) {
  const listEpoch = randomUUID();
  const transcriptEpoch = randomUUID();
  const list = new Set<Subscriber<ChatSessionsEvent>>();
  const bySession = new Map<string, Set<Subscriber<ChatTranscriptEvent>>>();

  const detach = chat.subscribe((event, transcript) => {
    const syncId = sequencer.next();
    const frame = { epoch: listEpoch, syncId, event };
    for (const subscriber of list) subscriber.emit(frame);

    if (!transcript) return;
    const id = transcript.kind === 'remove' ? transcript.sessionId : transcript.session.id;
    const subscribers = bySession.get(id);
    if (!subscribers) return;
    const update = { epoch: transcriptEpoch, syncId, event: transcript };
    for (const subscriber of subscribers) subscriber.emit(update);
    if (transcript.kind === 'remove') {
      bySession.delete(id);
      // A deletion can race the initial snapshot. Let its relay flush the buffered remove first.
      queueMicrotask(() => {
        for (const subscriber of subscribers) subscriber.end?.();
      });
    }
  });

  const sessions: SyncBackend<
    ChatSessionsSyncArgs,
    ChatSessionsSnapshot,
    ChatSessionsEvent,
    ChatSessionsEvent
  > = {
    async read(_args, cursor, page) {
      return snapshotPage(listEpoch, sequencer.current(), cursor, page, (request) =>
        chat.list(request),
      );
    },
    subscribe(_args, emit, end) {
      const subscriber = { emit, end };
      list.add(subscriber);
      return () => list.delete(subscriber);
    },
  };
  const transcript: SyncBackend<
    ChatTranscriptSyncArgs,
    ChatTranscriptSnapshot,
    ChatTranscriptEvent,
    ChatTranscriptEvent
  > = {
    async read({ sessionId }, cursor, page) {
      return snapshotPage(transcriptEpoch, sequencer.current(), cursor, page, (request) =>
        chat.transcript(sessionId, request),
      );
    },
    subscribe({ sessionId }, emit, end) {
      const subscribers = bySession.get(sessionId) ?? new Set<Subscriber<ChatTranscriptEvent>>();
      bySession.set(sessionId, subscribers);
      const subscriber = { emit, end };
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
        if (subscribers.size === 0 && bySession.get(sessionId) === subscribers)
          bySession.delete(sessionId);
      };
    },
  };
  return { sessions, transcript, detach };
}
