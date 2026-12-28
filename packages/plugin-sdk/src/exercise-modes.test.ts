import { describe, expect, test } from 'vitest';
import { ATTEMPT_MODES } from '@ophinion/protocol/learning/descriptor';
import {
  EXERCISE_MODE_CRITERIA_MAX_LENGTH,
  EXERCISE_MODE_MAX_CONTRACTS,
  EXERCISE_MODE_PLUGIN_ID,
  EXERCISE_MODE_POINT_NAME,
  FIRST_PARTY_EXERCISE_MODES,
  exerciseModeContributionId,
  validateExerciseModeContribution,
} from './exercise-modes.js';
import { PluginError } from './plugin-error.js';

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    owner: 'demo-plugin',
    mode: 'recall',
    criteria: 'Requires a nonblank explanation before confirmation.',
    ...overrides,
  };
}

function expectPluginError(action: () => unknown, code: string): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PluginError);
  expect((caught as PluginError).code).toBe(code);
}

describe('exercise mode descriptors', () => {
  test('first-party catalog covers all attempt modes in stable order', () => {
    expect(EXERCISE_MODE_POINT_NAME).toBe('exercise.mode');
    expect(EXERCISE_MODE_PLUGIN_ID).toBe('exercise-modes');
    expect(EXERCISE_MODE_MAX_CONTRACTS).toBe(ATTEMPT_MODES.length);
    expect(FIRST_PARTY_EXERCISE_MODES.map((entry) => entry.mode)).toEqual(ATTEMPT_MODES);
    for (const entry of FIRST_PARTY_EXERCISE_MODES) {
      expect(entry.owner).toBe(EXERCISE_MODE_PLUGIN_ID);
      expect(entry.criteria.trim().length).toBeGreaterThan(0);
      expect(entry.description?.trim().length).toBeGreaterThan(0);
      expect(Object.isFrozen(entry)).toBe(true);
      expect(exerciseModeContributionId(entry.mode)).toBe(entry.mode.replace(/_/g, '-'));
    }
    expect(Object.isFrozen(FIRST_PARTY_EXERCISE_MODES)).toBe(true);
  });

  test('validates minimal and described metadata and freezes the result', () => {
    const minimal = validateExerciseModeContribution(descriptor(), {
      expectedOwner: 'demo-plugin',
      contributionId: 'recall',
    });
    expect(minimal).toEqual({
      owner: 'demo-plugin',
      mode: 'recall',
      criteria: 'Requires a nonblank explanation before confirmation.',
    });
    expect('description' in minimal).toBe(false);
    expect(Object.isFrozen(minimal)).toBe(true);

    const described = validateExerciseModeContribution(
      descriptor({ description: 'Retrieval practice with reasoning.' }),
      { expectedOwner: 'demo-plugin', contributionId: 'recall' },
    );
    expect(described.description).toBe('Retrieval practice with reasoning.');
  });

  test('accepts underscore and kebab-case ids for code_reading', () => {
    const mode = descriptor({ owner: 'demo-plugin', mode: 'code_reading' });
    for (const id of ['code_reading', 'code-reading']) {
      const normalized = validateExerciseModeContribution(mode, {
        expectedOwner: 'demo-plugin',
        contributionId: id,
      });
      expect(normalized.mode).toBe('code_reading');
    }
    expectPluginError(
      () =>
        validateExerciseModeContribution(mode, {
          expectedOwner: 'demo-plugin',
          contributionId: 'diagnostic',
        }),
      'invalid_identifier',
    );
  });

  test('rejects invalid owners, modes, bounds, callbacks and accessors', () => {
    let getterCalls = 0;
    const getterDescriptor = descriptor();
    Object.defineProperty(getterDescriptor, 'criteria', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'should not run';
      },
    });

    expectPluginError(
      () => validateExerciseModeContribution(descriptor(), { expectedOwner: 'other-plugin' }),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateExerciseModeContribution(descriptor({ owner: 'core' })),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateExerciseModeContribution(descriptor({ owner: 'Bad_Owner' })),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateExerciseModeContribution(descriptor({ mode: 'practice' })),
      'invalid_entry',
    );
    expectPluginError(
      () => validateExerciseModeContribution(descriptor({ criteria: '   ' })),
      'invalid_entry',
    );
    expectPluginError(
      () =>
        validateExerciseModeContribution(
          descriptor({ criteria: 'x'.repeat(EXERCISE_MODE_CRITERIA_MAX_LENGTH + 1) }),
        ),
      'invalid_entry',
    );
    expectPluginError(
      () => validateExerciseModeContribution(descriptor({ description: '' })),
      'invalid_entry',
    );
    expectPluginError(
      () => validateExerciseModeContribution({ ...descriptor(), onEvent: () => undefined }),
      'invalid_entry',
    );
    expectPluginError(() => validateExerciseModeContribution(getterDescriptor), 'invalid_entry');
    expectPluginError(() => validateExerciseModeContribution(null), 'invalid_entry');
    expectPluginError(() => validateExerciseModeContribution([]), 'invalid_entry');
    expect(getterCalls).toBe(0);
  });
});
