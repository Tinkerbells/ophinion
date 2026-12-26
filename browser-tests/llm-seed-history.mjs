import { openDaemonDatabase } from '../packages/daemon/dist/database/index.js';
import { ChatSessionStore, chatSessionsModule } from '../packages/daemon/dist/llm/chat-store.js';

// One extra session and one extra turn beyond the default tail pages, without provider calls.
const [, , path, modelId] = process.argv;
const db = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
try {
  const store = new ChatSessionStore(db);
  for (let session = 1; session <= 51; session++) {
    const sessionId = `history-${session}`;
    const turns = session === 1 ? 51 : 1;
    for (let turn = 1; turn <= turns; turn++) {
      const turnId = `${sessionId}-${turn}`;
      store.commit({
        chat: {
          sessionId,
          turnId,
          learnerMessageId: `q-${turnId}`,
          assistantMessageId: `a-${turnId}`,
          modelId,
          create: turn === 1,
        },
        learnerText: `Session ${session} question ${turn}`,
        assistantText: `Answer ${turn}`,
        stopped: false,
      });
    }
  }
} finally {
  db.close();
}
