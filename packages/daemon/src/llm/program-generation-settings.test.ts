import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ProgramGenerationRecord, ProgramGenerationRequest } from '@ophinion/protocol/program';
import { ConfigStore } from './config.js';
import { GatewayError } from './errors.js';
import { GrantStore } from './grants.js';
import { PermissionEngine } from './permissions.js';
import { ProviderRegistry } from './registry.js';
import { SecretStore } from './secrets.js';
import {
  createLlmSettingsRouter,
  LLM_SETTINGS_ACTIONS,
  type LlmSettingsDeps,
  type LlmSettingsMcpPort,
  type LlmSettingsProgramGenerationPort,
  type LlmSettingsResponse,
  type LlmSettingsRouter,
} from './settings.js';
import { createLlmSyncProjections, type LlmSyncProjections } from './sync-projection.js';
import { SyncSequencer } from '../sync/index.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const RECORD: ProgramGenerationRecord = {
  id: 'gen-1',
  source: { kind: 'goal' },
  status: 'ready',
  attempts: 1,
  maxAttempts: 2,
  createdAt: '2026-12-26T12:00:00.000Z',
  updatedAt: '2026-12-26T12:00:00.000Z',
  finishedAt: '2026-12-26T12:00:00.000Z',
};

const REQUEST: ProgramGenerationRequest = {
  source: { kind: 'goal', text: 'Prepare for interviews' },
  instruction: 'Start with fundamentals',
  route: { configId: 'cfg-1', model: 'model-a' },
  idempotencyKey: 'key-1',
  budget: { maxWallMs: 60_000 },
  deadlineAt: '2030-01-01T00:00:00.000Z',
};

const PROGRAM_ACTIONS = [
  'submitProgramGeneration',
  'getProgramGeneration',
  'listProgramGenerations',
  'cancelProgramGeneration',
  'applyProgramGeneration',
  'rejectProgramGeneration',
] as const;

interface PortCalls {
  method: string;
  callerId: string;
  args: unknown[];
}

interface Harness {
  deps: LlmSettingsDeps;
  router: LlmSettingsRouter;
  calls: PortCalls[];
  projections: LlmSyncProjections;
  engine: PermissionEngine;
  call(
    action: string,
    args: unknown,
    context?: { callerId?: string; admin?: boolean },
  ): Promise<LlmSettingsResponse>;
}

function emptyMcp(): LlmSettingsMcpPort {
  return {
    upsertServer: async () => undefined,
    removeServer: async () => undefined,
    getSnapshot: () => undefined,
    listSnapshots: () => [],
    refreshCatalog: async (serverId) => ({
      serverId,
      tools: [],
      refreshedAt: '2026-12-26T12:00:00.000Z',
      stale: false,
    }),
  };
}

async function createHarness(
  options: { port?: LlmSettingsProgramGenerationPort | null } = {},
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-program-settings-'));
  dirs.push(dataDir);
  const secrets = new SecretStore({ dataDir });
  await secrets.reload();
  const configStore = new ConfigStore({ dataDir, secrets });
  const registry = new ProviderRegistry({
    secretPresence: () => false,
    redact: (text) => text,
  });
  const grants = new GrantStore();
  const engine = new PermissionEngine({ permissionTimeoutMs: 60_000 });
  const projections = createLlmSyncProjections({ sequencer: new SyncSequencer() });
  const calls: PortCalls[] = [];
  const defaultPort: LlmSettingsProgramGenerationPort = {
    submit: async (callerId, request) => {
      calls.push({ method: 'submit', callerId, args: [request] });
      return RECORD;
    },
    get: async (callerId, generationId) => {
      calls.push({ method: 'get', callerId, args: [generationId] });
      return RECORD;
    },
    list: async (callerId, limit) => {
      calls.push({ method: 'list', callerId, args: [limit] });
      return { generations: [RECORD] };
    },
    cancel: async (callerId, generationId) => {
      calls.push({ method: 'cancel', callerId, args: [generationId] });
      return { ...RECORD, status: 'cancelled' };
    },
    apply: async (callerId, generationId) => {
      calls.push({ method: 'apply', callerId, args: [generationId] });
      return { ...RECORD, status: 'applied' };
    },
    reject: async (callerId, generationId) => {
      calls.push({ method: 'reject', callerId, args: [generationId] });
      return { ...RECORD, status: 'rejected' };
    },
  };
  const programGeneration = options.port === null ? undefined : (options.port ?? defaultPort);
  const deps: LlmSettingsDeps = {
    configStore,
    secrets,
    registry,
    grants,
    permissions: engine,
    mcp: emptyMcp(),
    projections,
    ...(programGeneration !== undefined ? { programGeneration } : {}),
    reportError: () => undefined,
  };
  const router = createLlmSettingsRouter(deps);
  return {
    deps,
    router,
    calls,
    projections,
    engine,
    call: (action, args, context) =>
      router.handle({ requestId: 'req-1', action, args }, context ?? { admin: true }),
  };
}

async function cleanup(h: Harness): Promise<void> {
  await h.router.flush();
  await h.projections.closeAndDrain();
  await h.engine.shutdown();
}

describe('program generation settings actions', () => {
  test('registers all actions as admin-only and wires the port with caller ids', async () => {
    for (const action of PROGRAM_ACTIONS) {
      expect(LLM_SETTINGS_ACTIONS).toContain(action);
    }
    const h = await createHarness();
    try {
      const denied = await h.call('listProgramGenerations', {}, { callerId: 'local' });
      expect(denied.error?.code).toBe('unauthorized');
      expect(h.calls).toEqual([]);

      const submitted = await h.call('submitProgramGeneration', REQUEST, {
        callerId: 'caller-7',
        admin: true,
      });
      expect(submitted.error).toBeNull();
      expect(submitted.result).toEqual(RECORD);
      expect(h.calls[0]).toEqual({
        method: 'submit',
        callerId: 'caller-7',
        args: [REQUEST],
      });

      const defaultCaller = await h.call('submitProgramGeneration', REQUEST);
      expect(defaultCaller.error).toBeNull();
      expect(h.calls[1]?.callerId).toBe('local');

      const got = await h.call(
        'getProgramGeneration',
        { generationId: 'gen-1' },
        {
          callerId: 'caller-7',
        },
      );
      expect(got.error?.code).toBe('unauthorized');

      const owned = await h.call(
        'getProgramGeneration',
        { generationId: 'gen-1' },
        {
          callerId: 'caller-7',
          admin: true,
        },
      );
      expect(owned.error).toBeNull();
      expect(owned.result).toEqual(RECORD);

      const listed = await h.call(
        'listProgramGenerations',
        { limit: 5 },
        {
          callerId: 'caller-7',
          admin: true,
        },
      );
      expect(listed.error).toBeNull();
      expect(listed.result).toEqual({ generations: [RECORD] });

      const cancelled = await h.call(
        'cancelProgramGeneration',
        { generationId: 'gen-1' },
        {
          callerId: 'caller-7',
          admin: true,
        },
      );
      expect(cancelled.result).toMatchObject({ status: 'cancelled' });
      const applied = await h.call(
        'applyProgramGeneration',
        { generationId: 'gen-1' },
        {
          callerId: 'caller-7',
          admin: true,
        },
      );
      expect(applied.result).toMatchObject({ status: 'applied' });
      const rejected = await h.call(
        'rejectProgramGeneration',
        { generationId: 'gen-1' },
        {
          callerId: 'caller-7',
          admin: true,
        },
      );
      expect(rejected.result).toMatchObject({ status: 'rejected' });
      expect(h.calls.map((entry) => entry.method)).toEqual([
        'submit',
        'submit',
        'get',
        'list',
        'cancel',
        'apply',
        'reject',
      ]);
      expect(h.calls[2]?.callerId).toBe('caller-7');
      expect(h.calls[3]?.args).toEqual([5]);
      expect(h.calls[4]?.args).toEqual(['gen-1']);
      expect(h.calls[5]?.args).toEqual(['gen-1']);
      expect(h.calls[6]?.args).toEqual(['gen-1']);
    } finally {
      await cleanup(h);
    }
  });

  test('rejects malformed arguments with invalid_request and never calls the port', async () => {
    const h = await createHarness();
    try {
      const invalidCases: Array<[string, unknown]> = [
        ['submitProgramGeneration', {}],
        ['submitProgramGeneration', { ...REQUEST, unknown: true }],
        ['submitProgramGeneration', { ...REQUEST, instruction: '   ' }],
        [
          'submitProgramGeneration',
          { ...REQUEST, source: { kind: 'goal', text: 'x', sessionId: 'session-1' } },
        ],
        ['getProgramGeneration', { generationId: '' }],
        ['getProgramGeneration', { generationId: 'gen-1', extra: true }],
        ['listProgramGenerations', { limit: 0 }],
        ['listProgramGenerations', { limit: 51 }],
        ['listProgramGenerations', { extra: true }],
        ['cancelProgramGeneration', { generationId: 'gen-1', extra: true }],
        ['applyProgramGeneration', {}],
        ['rejectProgramGeneration', { generationId: 7 }],
      ];
      for (const [action, args] of invalidCases) {
        const response = await h.call(action, args);
        expect(response.error?.code).toBe('invalid_request');
      }
      expect(h.calls).toEqual([]);
    } finally {
      await cleanup(h);
    }
  });

  test('maps missing port to unsupported and sanitizes unexpected failures', async () => {
    const unsupported = await createHarness({ port: null });
    try {
      const response = await unsupported.call('listProgramGenerations', {});
      expect(response.error?.code).toBe('unsupported');
    } finally {
      await cleanup(unsupported);
    }

    const failingPort: LlmSettingsProgramGenerationPort = {
      submit: async () => {
        throw new GatewayError({
          code: 'provider_not_configured',
          message: 'No provider configured',
          retryable: false,
        });
      },
      get: async () => {
        throw new Error('private internal failure at /tmp/secret');
      },
      list: async () => ({ generations: [] }),
      cancel: async () => RECORD,
      apply: async () => RECORD,
      reject: async () => RECORD,
    };
    const h = await createHarness({ port: failingPort });
    try {
      const mapped = await h.call('submitProgramGeneration', REQUEST);
      expect(mapped.error).toEqual({
        code: 'provider_not_configured',
        message: 'No provider configured',
        retryable: false,
      });
      const internal = await h.call('getProgramGeneration', { generationId: 'gen-1' });
      expect(internal.error).toEqual({
        code: 'internal',
        message: 'The settings request could not be completed.',
        retryable: false,
      });
      expect(JSON.stringify(internal)).not.toContain('private internal failure');
    } finally {
      await cleanup(h);
    }
  });
});
