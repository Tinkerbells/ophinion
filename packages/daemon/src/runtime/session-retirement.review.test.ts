import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createDaemonRuntime } from './composition.js';

describe('runtime session retirement', () => {
  test('awaits the durable retirement fence and propagates durable failures', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-retire-review-'));
    const runtime = await createDaemonRuntime({ dataDir, token: 'review-token' });
    try {
      const retirement = runtime.retireSession('session-review');
      expect(retirement).toBeInstanceOf(Promise);
      await retirement;

      const journal = await readFile(join(dataDir, 'learning', 'journal.jsonl'), 'utf8');
      expect(journal).toContain('"outcome":"session_retired"');
      expect(journal).toContain('"clientId":"session-review"');

      await runtime.stop();
      await expect(runtime.retireSession('session-after-stop')).rejects.toMatchObject({
        code: 'unavailable',
      });
    } finally {
      await runtime.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
