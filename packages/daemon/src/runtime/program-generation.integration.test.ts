import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import { openDaemonDatabase } from '../database/index.js';
import { chatSessionsModule } from '../llm/chat-schema.js';
import { programGenerationsModule } from '../llm/program-generation-schema.js';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';

const DOCUMENT = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    {
      id: 'javascript-scope',
      title: 'Lexical scope',
      description: 'Explain how closures capture bindings.',
      topic: 'javascript',
      prerequisites: [],
    },
    {
      id: 'javascript-closures',
      title: 'Closures',
      description: 'Explain how a function retains access to its lexical environment.',
      topic: 'javascript',
      prerequisites: ['javascript-scope'],
    },
  ],
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

async function startFixtureProvider(): Promise<{
  baseUrl: string;
  hangNext(): void;
  waitForHangingRequest(): Promise<void>;
  waitForAbort(): Promise<void>;
  close(): Promise<void>;
}> {
  let hanging = false;
  let hangingRequest = deferred<void>();
  let aborted = deferred<void>();
  let abortedOnce = false;
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'program-model', name: 'Program Model' }] }));
      return;
    }
    if (request.method === 'POST' && request.url?.endsWith('/chat/completions')) {
      request.resume();
      request.once('end', () => {
        if (hanging) {
          hangingRequest.resolve(undefined);
          const onClosed = (): void => {
            if (abortedOnce) return;
            abortedOnce = true;
            aborted.resolve(undefined);
          };
          request.socket.once('close', onClosed);
          response.once('close', onClosed);
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: JSON.stringify(DOCUMENT) },
              },
            ],
            usage: { prompt_tokens: 21, completion_tokens: 13, total_tokens: 34 },
          }),
        );
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const listening = deferred<void>();
  server.once('error', () => listening.resolve(undefined));
  server.listen(0, '127.0.0.1', () => listening.resolve(undefined));
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('Program generation fixture provider did not bind a port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    hangNext() {
      hanging = true;
      hangingRequest = deferred<void>();
      aborted = deferred<void>();
      abortedOnce = false;
    },
    waitForHangingRequest: () => hangingRequest.promise,
    waitForAbort: () => aborted.promise,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function callSettings(
  runtime: DaemonRuntime,
  action: string,
  args: unknown,
): Promise<unknown> {
  const response = await runtime.llm.settingsRouter.handle(
    { requestId: `${action}-${Date.now()}`, action, args },
    { callerId: 'local', admin: true },
  );
  if (response.error !== null) {
    throw new Error(`${action} failed: ${response.error.code}: ${response.error.message}`);
  }
  return response.result;
}

async function configureProvider(runtime: DaemonRuntime, baseUrl: string): Promise<void> {
  await callSettings(runtime, 'setProviderConfig', {
    config: {
      id: 'program-provider',
      type: 'openai-compatible',
      label: 'Program Provider',
      enabled: true,
      settings: { baseUrl, model: 'program-model' },
      tools: { enabled: false, disabledTools: [] },
    },
  });
  await callSettings(runtime, 'refreshCatalog', { configId: 'program-provider' });
  await callSettings(runtime, 'setRouting', {
    routing: {
      defaultRoute: { configId: 'program-provider', model: 'program-model' },
      purposes: {},
    },
  });
  await callSettings(runtime, 'setGrant', {
    target: 'caller',
    callerId: 'local',
    grants: ['llm.generate'],
  });
}

async function waitForGeneration(
  runtime: DaemonRuntime,
  generationId: string,
  done: (record: ProgramGenerationRecord) => boolean,
  timeoutMs = 5_000,
): Promise<ProgramGenerationRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = (await callSettings(runtime, 'getProgramGeneration', {
      generationId,
    })) as ProgramGenerationRecord;
    if (done(record)) return record;
    if (Date.now() > deadline) {
      throw new Error(`Program generation ${generationId} did not settle: ${record.status}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('daemon runtime generates, applies, recovers, retrieves and cancels program generations end to end', async () => {
  const provider = await startFixtureProvider();
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-program-runtime-'));
  try {
    const setup = await createDaemonRuntime({
      dataDir,
      token: 'program-generation-runtime-token',
      tcp: false,
    });
    try {
      await setup.start();
      await configureProvider(setup, provider.baseUrl);
    } finally {
      await setup.stop();
    }

    const first = await createDaemonRuntime({
      dataDir,
      token: 'program-generation-runtime-token',
      tcp: false,
    });
    try {
      await first.start();
      const submitted = (await callSettings(first, 'submitProgramGeneration', {
        source: { kind: 'goal', text: 'Refresh frontend interview fundamentals' },
        instruction: 'Keep prerequisite order explicit.',
        idempotencyKey: 'program-e2e-1',
        budget: { maxWallMs: 5_000 },
      })) as ProgramGenerationRecord;
      expect(submitted.status === 'queued' || submitted.status === 'running').toBe(true);

      const ready = await waitForGeneration(
        first,
        submitted.id,
        (record) => record.status === 'ready',
      );
      expect(ready.document).toEqual(DOCUMENT);
      expect(ready.diff?.summary).toEqual({
        created: 2,
        updated: 0,
        unchanged: 0,
        prerequisitesChanged: 1,
      });

      const applied = (await callSettings(first, 'applyProgramGeneration', {
        generationId: submitted.id,
      })) as ProgramGenerationRecord;
      expect(applied.status).toBe('applied');
      expect(applied.appliedSyncId).toBeGreaterThan(0);
      expect(applied.diff?.summary).toEqual({
        created: 2,
        updated: 0,
        unchanged: 0,
        prerequisitesChanged: 1,
      });
      expect(
        first.learning
          .conceptViews()
          .map((concept) => concept.id)
          .sort(),
      ).toEqual(['javascript-closures', 'javascript-scope']);
      expect(first.learning.plan().items.map((item) => item.conceptId)).toEqual([
        'javascript-scope',
      ]);
      const journalSeq = first.learning.journalSeq;

      const duplicate = (await callSettings(first, 'applyProgramGeneration', {
        generationId: submitted.id,
      })) as ProgramGenerationRecord;
      expect(duplicate.status).toBe('applied');
      expect(duplicate.appliedSyncId).toBe(applied.appliedSyncId);
      expect(duplicate.diff?.summary).toEqual(applied.diff?.summary);
      expect(first.learning.journalSeq).toBe(journalSeq);
    } finally {
      await first.stop();
    }

    const second = await createDaemonRuntime({
      dataDir,
      token: 'program-generation-runtime-token',
      tcp: false,
    });
    try {
      await second.start();
      const restored = (await callSettings(second, 'getProgramGeneration', {
        generationId: 'not-a-real-id',
      }).catch((error: unknown) => error)) as Error;
      expect(restored).toBeInstanceOf(Error);
      const recovered = (await callSettings(second, 'listProgramGenerations', {
        limit: 5,
      })) as { generations: ProgramGenerationRecord[] };
      expect(recovered.generations).toHaveLength(1);
      expect(recovered.generations[0]).toMatchObject({
        status: 'applied',
        document: DOCUMENT,
        diff: { summary: { created: 2, updated: 0, unchanged: 0, prerequisitesChanged: 1 } },
      });

      provider.hangNext();
      const active = (await callSettings(second, 'submitProgramGeneration', {
        source: { kind: 'goal', text: 'Prepare for a systems interview' },
        idempotencyKey: 'program-e2e-cancel',
        budget: { maxWallMs: 5_000 },
      })) as ProgramGenerationRecord;
      await provider.waitForHangingRequest();
      const running = await waitForGeneration(
        second,
        active.id,
        (record) => record.status === 'running',
      );
      const cancelled = (await callSettings(second, 'cancelProgramGeneration', {
        generationId: running.id,
      })) as ProgramGenerationRecord;
      expect(cancelled.status).toBe('cancelled');
      await provider.waitForAbort();
      expect(cancelled.taskId).toBeDefined();
      if (cancelled.taskId !== undefined) {
        expect(second.llm.taskStore.get(cancelled.taskId)?.status).toBe('cancelled');
      }
    } finally {
      await second.stop();
    }

    const database = await openDaemonDatabase({
      path: join(dataDir, 'daemon.db'),
      modules: [chatSessionsModule, programGenerationsModule],
    });
    try {
      const generations = database.read((sql) =>
        sql.get<{ count: number }>('SELECT count(*) AS count FROM program_generations'),
      );
      expect(generations?.count).toBe(2);
      const chatMessages = database.read((sql) =>
        sql.get<{ count: number }>('SELECT count(*) AS count FROM chat_messages'),
      );
      expect(chatMessages?.count).toBe(0);
    } finally {
      database.close();
    }
  } finally {
    await provider.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 20_000);
