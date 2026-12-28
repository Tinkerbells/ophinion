import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import type { TaskSubmitRequest } from '@ophinion/protocol/llm';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';

const configId = 'local-model';
const model = 'lesson/one';
const modelId = `${configId}/${model}`;
const access = { modelId, enabled: true };
const owner = { callerId: 'local', admin: true };

function settings(runtime: DaemonRuntime, action: string, args: unknown, caller = owner) {
  return runtime.llm.settingsRouter.handle({ requestId: action, action, args }, caller);
}

function turn(id: string): TaskSubmitRequest {
  return {
    purpose: 'chat',
    messages: [{ role: 'user', content: 'Make me a two-week study plan.' }],
    chat: {
      create: true,
      modelId,
      sessionId: id,
      turnId: `turn-${id}`,
      learnerMessageId: `question-${id}`,
      assistantMessageId: `reply-${id}`,
      tutor: { intent: 'conversation' },
    },
    idempotencyKey: id,
    route: { configId, model },
    budget: { maxWallMs: 10000 },
    deadlineAt: new Date(Date.now() + 10000).toISOString(),
  };
}

async function openRuntime(dataDir: string, baseUrl: string) {
  const runtime = await createDaemonRuntime({ dataDir, tcp: false });
  try {
    await runtime.start();
    const result = await settings(runtime, 'setProviderConfig', {
      config: {
        id: configId,
        type: 'openai-compatible',
        label: 'Tutor test',
        enabled: true,
        settings: { baseUrl, model, supportsStreaming: false },
        tools: { enabled: true, disabledTools: [] },
      },
    });
    expect(result.error).toBeNull();
    await settings(runtime, 'setGrant', {
      target: 'caller',
      callerId: 'local',
      grants: ['llm.generate'],
    });
    return runtime;
  } catch (error) {
    await runtime.stop();
    throw error;
  }
}

test('model consent survives restart but never follows a changed endpoint or gives another caller access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-consent-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: model }, { id: 'other' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  let runtime: DaemonRuntime | undefined;
  try {
    runtime = await openRuntime(root, baseUrl);
    const groups = runtime.llm.grants.getToolGroups();
    for (const caller of [
      { ...owner, admin: false },
      { ...owner, callerId: 'plugin' },
    ]) {
      const denied = await settings(runtime, 'setTutorAccess', access, caller);
      expect(denied.error?.code).toBe('unauthorized');
    }
    const forged = await settings(runtime, 'setTutorAccess', { ...access, callerId: 'local' });
    expect(forged.error?.code).toBe('invalid_request');
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual({
      available: true,
      enabled: false,
    });
    expect((await settings(runtime, 'setTutorAccess', access)).result).toEqual({
      available: true,
      enabled: true,
    });
    expect(
      (await settings(runtime, 'getTutorAccess', { modelId: `${configId}/other` })).result,
    ).toMatchObject({ enabled: false });
    expect(runtime.llm.grants.getCallerGrants('local')).toEqual(['llm.generate']);
    expect(runtime.llm.grants.getToolGroups()).toEqual(groups);
    expect(runtime.llm.grants.getRouteGrants('default')).toEqual({});
    await runtime.stop();
    runtime = await openRuntime(root, baseUrl);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual({
      available: true,
      enabled: true,
    });
    await runtime.stop();
    runtime = await openRuntime(root, `${baseUrl}/changed`);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual({
      available: true,
      enabled: false,
    });
  } finally {
    await runtime?.stop();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('widget discovery is a separate model grant, bounded by provider and route policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-widgets-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: model }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const endpoint = `http://127.0.0.1:${address.port}/v1`;
  let runtime: DaemonRuntime | undefined;
  try {
    runtime = await openRuntime(root, endpoint);
    expect((await settings(runtime, 'setTutorAccess', access)).result).not.toHaveProperty(
      'widgets',
    );
    const expanded = { ...access, discoverWidgets: true };
    const expected = {
      available: true,
      enabled: true,
      discoverWidgets: true,
      widgets: expect.arrayContaining([
        'ai-tutor/Ordering@1',
        'ai-tutor/Matching@1',
        'ai-tutor/CodeTrace@1',
      ]),
    };
    expect((await settings(runtime, 'setTutorAccess', expanded)).result).toEqual(expected);
    expect(runtime.llm.grants.getRouteGrants('default')).toEqual({});
    await runtime.stop();
    runtime = await openRuntime(root, endpoint);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual(expected);
    const route = { target: 'route', routeKey: 'default' };
    const limited = { coreTools: ['learning.present', 'ui.describe'] };
    expect((await settings(runtime, 'setGrant', { ...route, grants: limited })).error).toBeNull();
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).not.toHaveProperty(
      'widgets',
    );
    const grants = { coreTools: [...limited.coreTools, 'ui.search'] };
    expect((await settings(runtime, 'setGrant', { ...route, grants })).error).toBeNull();
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual(expected);
    expect(
      (await settings(runtime, 'setTutorAccess', { ...access, discoverWidgets: false })).result,
    ).toEqual({ available: true, enabled: true });
    expect((await settings(runtime, 'setTutorAccess', access)).result).not.toHaveProperty(
      'widgets',
    );
    expect((await settings(runtime, 'setTutorAccess', expanded)).result).toEqual(expected);
    await runtime.stop();
    runtime = await openRuntime(root, `${endpoint}/moved`);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual({
      available: true,
      enabled: false,
    });
    expect((await settings(runtime, 'setGrant', { ...route, grants: {} })).error).toBeNull();
    expect((await settings(runtime, 'setTutorAccess', access)).result).not.toHaveProperty(
      'widgets',
    );
  } finally {
    await runtime?.stop();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('hidden provider models cannot receive lesson consent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-hidden-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: model }, { id: 'other' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  let runtime: DaemonRuntime | undefined;
  try {
    runtime = await openRuntime(root, baseUrl);
    const hiddenModel = `${configId}/other`;
    expect(
      (
        await settings(runtime, 'setProviderModels', {
          configId,
          models: { manual: [], hidden: ['other'] },
        })
      ).error,
    ).toBeNull();
    expect(
      (await settings(runtime, 'getTutorAccess', { modelId: hiddenModel })).result,
    ).toMatchObject({ available: false, enabled: false });
    expect(
      (await settings(runtime, 'setTutorAccess', { modelId: hiddenModel, enabled: true })).error
        ?.code,
    ).toBe('unsupported');
  } finally {
    await runtime?.stop();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy persisted tutor opt-ins are retired and fresh lesson consent has an identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-legacy-consent-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: model }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  let runtime: DaemonRuntime | undefined;
  const readConsentId = (): string | undefined => {
    const db = new DatabaseSync(join(root, 'daemon.db'));
    try {
      const row = db
        .prepare('SELECT consent_id FROM tutor_lesson_consent WHERE model_id = ?')
        .get(modelId) as { consent_id?: unknown } | undefined;
      return typeof row?.consent_id === 'string' ? row.consent_id : undefined;
    } finally {
      db.close();
    }
  };
  try {
    runtime = await openRuntime(root, baseUrl);
    const fingerprint = runtime.llm.providerRegistry.getFingerprint(configId);
    if (!fingerprint) throw new Error('Expected the configured provider fingerprint');
    await runtime.stop();
    runtime = undefined;
    const raw = new DatabaseSync(join(root, 'daemon.db'));
    raw.exec(`
      DROP TABLE tutor_lesson_consent;
      CREATE TABLE tutor_access (
        model_id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        provider_fingerprint TEXT NOT NULL
      ) STRICT;
    `);
    raw
      .prepare(
        'INSERT INTO tutor_access (model_id, config_id, provider_fingerprint) VALUES (?, ?, ?)',
      )
      .run(modelId, configId, fingerprint);
    raw
      .prepare(
        "UPDATE schema_versions SET version = 1, min_reader_version = 1 WHERE module = 'tutor-access'",
      )
      .run();
    raw.close();

    runtime = await openRuntime(root, baseUrl);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toEqual({
      available: true,
      enabled: false,
    });
    expect((await settings(runtime, 'setTutorAccess', access)).result).toEqual({
      available: true,
      enabled: true,
    });
    const firstConsent = readConsentId();
    expect(firstConsent).toEqual(expect.any(String));
    expect((await settings(runtime, 'setTutorAccess', access)).result).toEqual({
      available: true,
      enabled: true,
    });
    expect(readConsentId()).toBe(firstConsent);
    expect(
      (await settings(runtime, 'setTutorAccess', { modelId, enabled: false })).result,
    ).toMatchObject({ enabled: false });
    expect(readConsentId()).toBeUndefined();
    expect((await settings(runtime, 'setTutorAccess', access)).result).toMatchObject({
      enabled: true,
    });
    expect(readConsentId()).not.toBe(firstConsent);
  } finally {
    await runtime?.stop();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(['plugin', 'consent', 'discovery'])(
  'withdrawing %s during a continuation aborts the task and blocks a late program offer',
  async (withdraw) => {
    const root = await mkdtemp(join(tmpdir(), 'ophinion-withdraw-'));
    const provider = new EventEmitter();
    const continuation = once(provider, 'continuation', { signal: AbortSignal.timeout(5000) });
    let releaseContinuation!: () => void;
    const continuationGate = new Promise<void>((resolve) => {
      releaseContinuation = resolve;
    });
    let calls = 0;
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.method === 'GET') {
        response.end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      request.resume();
      calls += 1;
      if (calls === 1) {
        response.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'lookup',
                      type: 'function',
                      function:
                        withdraw === 'discovery'
                          ? {
                              name: 'core_ui_search',
                              arguments: JSON.stringify({ query: 'order' }),
                            }
                          : { name: 'core_learning_get_plan', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 22, completion_tokens: 12, total_tokens: 34 },
          }),
        );
        return;
      }
      provider.emit('continuation');
      void continuationGate.then(() => {
        if (!response.destroyed && !response.writableEnded) {
          response.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'offer',
                        type: 'function',
                        function: {
                          name: 'core_learning_present',
                          arguments: JSON.stringify({
                            mode: 'program',
                            goal: 'Study JavaScript for two weeks.',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 22, completion_tokens: 12, total_tokens: 34 },
            }),
          );
        }
        provider.emit('offered');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    let runtime: DaemonRuntime | undefined;
    try {
      runtime = await openRuntime(root, `http://127.0.0.1:${address.port}/v1`);
      const { gateway, taskStore } = runtime.llm;
      await expect(gateway.submitTask('local', turn('before'))).rejects.toMatchObject({
        code: 'unauthorized',
      });
      const request = turn('uncommitted');
      if (withdraw === 'discovery') request.chat!.tutor!.widgets = ['ai-tutor/Ordering@1'];
      expect(
        (
          await settings(runtime, 'setTutorAccess', {
            ...access,
            discoverWidgets: withdraw === 'discovery',
          })
        ).error,
      ).toBeNull();
      const { taskId } = await gateway.submitTask('local', request);
      await continuation;
      if (withdraw === 'plugin') await runtime.pluginHost.disable('ai-tutor');
      else if (withdraw === 'discovery') {
        expect(
          (await settings(runtime, 'setTutorAccess', { ...access, discoverWidgets: false })).error,
        ).toBeNull();
      } else
        expect(
          (await settings(runtime, 'setTutorAccess', { modelId, enabled: false })).error,
        ).toBeNull();
      expect((await gateway.getTask('local', taskId)).status).toBe('cancelled');
      expect(taskStore.isChatSessionActive('uncommitted')).toBe(false);
      expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toMatchObject({
        enabled: withdraw === 'discovery',
      });
      const offered = once(provider, 'offered', { signal: AbortSignal.timeout(5000) });
      releaseContinuation();
      await offered;
      const late = await settings(runtime, 'tutorProgramAction', {
        kind: 'generate',
        sessionId: 'uncommitted',
        messageId: 'reply-uncommitted',
      });
      expect(late.error?.code).toBe('not_found');
      expect(calls).toBe(2);
      expect(runtime.learning.journalSeq).toBe(0);
      const direct = await settings(runtime, 'studyAction', {
        sessionId: 'manual',
        operationId: 'next',
        kind: 'start',
        action: 'next',
      });
      expect(direct.result).toMatchObject({ empty: 'no_concepts' });
      expect(calls).toBe(2);
    } finally {
      await runtime?.stop();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15000,
);
