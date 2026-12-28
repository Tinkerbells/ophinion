import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ATTEMPT_MODES, type AttemptMode } from '@ophinion/protocol/learning/descriptor';
import {
  EXERCISE_MODE_CRITERIA_MAX_LENGTH,
  EXERCISE_MODE_PLUGIN_ID,
  FIRST_PARTY_EXERCISE_MODES,
  PluginError,
  type ExerciseModeContribution,
} from '@ophinion/plugin-sdk';
import type { PluginServerContext } from '@ophinion/plugin-sdk/server';
import {
  exerciseModePoint,
  exerciseModes,
  PluginHost,
  registerFirstPartyExerciseModes,
  type PluginHostOptions,
} from './index.js';

let root: string;
let host: PluginHost;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ophinion-exercise-modes-'));
  const options: PluginHostOptions = { hostVersion: '1.0.0', dataRoot: join(root, 'data') };
  host = new PluginHost(options);
});

afterEach(async () => {
  await host.close();
  await rm(root, { recursive: true, force: true });
});

function manifest(id: string) {
  return {
    id,
    version: '1.0.0',
    requirements: { ophinion: '*' },
    capabilities: [],
    entries: { server: 'server.js' },
  };
}

function descriptor(
  owner: string,
  mode: AttemptMode,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    owner,
    mode,
    criteria: `Criteria for ${mode}.`,
    ...overrides,
  };
}

async function enableContributor(id: string, contribute: (context: PluginServerContext) => void) {
  await host.installBuiltin(manifest(id), {
    activate: (context) => {
      contribute(context);
    },
  });
  return host.enable(id);
}

describe('exercise mode host contracts', () => {
  test('registers first-party modes without AI services and removes them on disable', async () => {
    await registerFirstPartyExerciseModes(host);

    expect(host.getSnapshot().plugins).toMatchObject([
      {
        id: EXERCISE_MODE_PLUGIN_ID,
        status: 'ready',
        requestedCapabilities: [],
        grantedCapabilities: [],
      },
    ]);
    const modes = exerciseModes(host);
    expect(modes).toEqual(FIRST_PARTY_EXERCISE_MODES);
    expect(modes.map((entry) => entry.mode)).toEqual(ATTEMPT_MODES);
    expect(Object.isFrozen(modes)).toBe(true);
    expect(Object.isFrozen(modes[0])).toBe(true);
    expect(host.getContributions(exerciseModePoint).map((entry) => entry.id)).toEqual([
      'diagnostic',
      'recall',
      'explain',
      'code-reading',
    ]);

    await host.disable(EXERCISE_MODE_PLUGIN_ID);
    expect(exerciseModes(host)).toEqual([]);
    expect(modes).toEqual(FIRST_PARTY_EXERCISE_MODES);

    await registerFirstPartyExerciseModes(host);
    expect(exerciseModes(host)).toEqual(FIRST_PARTY_EXERCISE_MODES);
  });

  test('repeated and concurrent registration is idempotent', async () => {
    await Promise.all([
      registerFirstPartyExerciseModes(host),
      registerFirstPartyExerciseModes(host),
    ]);
    await registerFirstPartyExerciseModes(host);
    expect(host.getSnapshot().plugins).toHaveLength(1);
    expect(exerciseModes(host)).toEqual(FIRST_PARTY_EXERCISE_MODES);
  });

  test('rejects duplicate mode and owner conflicts without replacing existing criteria', async () => {
    await registerFirstPartyExerciseModes(host);
    const before = exerciseModes(host);

    let code: string | undefined;
    const duplicate = await enableContributor('other-plugin', (context) => {
      try {
        context.contribute(
          exerciseModePoint,
          'recall',
          descriptor('other-plugin', 'recall') as unknown as ExerciseModeContribution,
        );
      } catch (error) {
        if (error instanceof PluginError) code = error.code;
      }
    });
    expect(duplicate.status).toBe('ready');
    expect(code).toBe('duplicate_contribution');
    expect(exerciseModes(host)).toEqual(before);

    code = undefined;
    const ownerConflict = await enableContributor('owner-thief', (context) => {
      try {
        context.contribute(
          exerciseModePoint,
          'diagnostic',
          descriptor(EXERCISE_MODE_PLUGIN_ID, 'diagnostic') as unknown as ExerciseModeContribution,
        );
      } catch (error) {
        if (error instanceof PluginError) code = error.code;
      }
    });
    expect(ownerConflict.status).toBe('ready');
    expect(code).toBe('invalid_identifier');
    expect(exerciseModes(host)).toEqual(before);
  });

  test('supports third-party mode ownership and rejects another plugin taking the mode', async () => {
    let code: string | undefined;
    const custom = await enableContributor('custom-modes', (context) => {
      context.contribute(
        exerciseModePoint,
        'explain',
        descriptor('custom-modes', 'explain') as unknown as ExerciseModeContribution,
      );
      try {
        context.contribute(
          exerciseModePoint,
          'explain',
          descriptor('custom-modes', 'explain') as unknown as ExerciseModeContribution,
        );
      } catch (error) {
        if (error instanceof PluginError) code = error.code;
      }
    });
    expect(custom.status).toBe('ready');
    expect(code).toBe('duplicate_contribution');
    expect(exerciseModes(host)).toMatchObject([
      { owner: 'custom-modes', mode: 'explain', criteria: 'Criteria for explain.' },
    ]);

    let conflict: string | undefined;
    const second = await enableContributor('second-plugin', (context) => {
      try {
        context.contribute(
          exerciseModePoint,
          'explain',
          descriptor('second-plugin', 'explain') as unknown as ExerciseModeContribution,
        );
      } catch (error) {
        if (error instanceof PluginError) conflict = error.code;
      }
    });
    expect(second.status).toBe('ready');
    expect(conflict).toBe('duplicate_contribution');
    expect(exerciseModes(host)).toMatchObject([{ owner: 'custom-modes', mode: 'explain' }]);

    await host.disable('custom-modes');
    expect(exerciseModes(host)).toEqual([]);
  });

  test('validates metadata, limits and callbacks before registration', async () => {
    let getterCalls = 0;
    const getterDescriptor = descriptor('bad-plugin', 'recall');
    Object.defineProperty(getterDescriptor, 'criteria', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'should not run';
      },
    });
    const cases: Array<{
      id: string;
      value: unknown;
      contributionId: string;
      code: string;
    }> = [
      {
        id: 'reserved-owner',
        value: descriptor('core', 'recall'),
        contributionId: 'recall',
        code: 'invalid_identifier',
      },
      {
        id: 'owner-mismatch',
        value: descriptor('other-plugin', 'recall'),
        contributionId: 'recall',
        code: 'invalid_identifier',
      },
      {
        id: 'bad-mode',
        value: descriptor('bad-mode', 'recall', { mode: 'practice' }),
        contributionId: 'recall',
        code: 'invalid_entry',
      },
      {
        id: 'bad-criteria',
        value: descriptor('bad-criteria', 'recall', {
          criteria: 'x'.repeat(EXERCISE_MODE_CRITERIA_MAX_LENGTH + 1),
        }),
        contributionId: 'recall',
        code: 'invalid_entry',
      },
      {
        id: 'empty-criteria',
        value: descriptor('empty-criteria', 'recall', { criteria: '  ' }),
        contributionId: 'recall',
        code: 'invalid_entry',
      },
      {
        id: 'bad-description',
        value: descriptor('bad-description', 'recall', { description: '' }),
        contributionId: 'recall',
        code: 'invalid_entry',
      },
      {
        id: 'callback',
        value: { ...descriptor('callback', 'recall'), onSelect: () => undefined },
        contributionId: 'recall',
        code: 'invalid_entry',
      },
      { id: 'getter', value: getterDescriptor, contributionId: 'recall', code: 'invalid_entry' },
      {
        id: 'wrong-id',
        value: descriptor('wrong-id', 'recall'),
        contributionId: 'explain',
        code: 'invalid_identifier',
      },
    ];

    for (const testCase of cases) {
      let errorCode: string | undefined;
      const result = await enableContributor(testCase.id, (context) => {
        try {
          context.contribute(
            exerciseModePoint,
            testCase.contributionId,
            testCase.value as unknown as ExerciseModeContribution,
          );
        } catch (error) {
          if (error instanceof PluginError) errorCode = error.code;
        }
      });
      expect(result.status, testCase.id).toBe('ready');
      expect(errorCode, testCase.id).toBe(testCase.code);
    }
    expect(getterCalls).toBe(0);
    expect(exerciseModes(host)).toEqual([]);
  });
});
