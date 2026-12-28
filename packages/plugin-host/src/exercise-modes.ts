import {
  defineExtensionPoint,
  EXERCISE_MODE_MAX_CONTRACTS,
  EXERCISE_MODE_PLUGIN_ID,
  EXERCISE_MODE_POINT_NAME,
  FIRST_PARTY_EXERCISE_MODES,
  exerciseModeContributionId,
  PluginError,
  validateExerciseModeContribution,
  type ExerciseModeContribution,
  type PluginExtensionPoint,
  type PluginManifest,
} from '@ophinion/plugin-sdk';
import type { PluginServerModule } from '@ophinion/plugin-sdk/server';
import type { PluginHost } from './host.js';

export {
  EXERCISE_MODE_CRITERIA_MAX_LENGTH,
  EXERCISE_MODE_DESCRIPTION_MAX_LENGTH,
  EXERCISE_MODE_MAX_CONTRACTS,
  EXERCISE_MODE_OWNER_MAX_LENGTH,
  EXERCISE_MODE_PLUGIN_ID,
  EXERCISE_MODE_POINT_NAME,
  FIRST_PARTY_EXERCISE_MODES,
  exerciseModeContributionId,
  validateExerciseModeContribution,
  type ExerciseModeContribution,
  type ExerciseModeValidationOptions,
} from '@ophinion/plugin-sdk';

/** Host extension point for owned educational criteria of core attempt modes. */
export const exerciseModePoint: PluginExtensionPoint<ExerciseModeContribution> =
  defineExtensionPoint(EXERCISE_MODE_POINT_NAME);

/**
 * Returns active, owner-checked exercise mode criteria in registration order. Invalid or
 * duplicate entries are skipped so readers can fall back to manual mode handling.
 */
export function exerciseModes(host: PluginHost): readonly ExerciseModeContribution[] {
  const modes: ExerciseModeContribution[] = [];
  const seen = new Set<ExerciseModeContribution['mode']>();
  for (const contribution of host.getContributions(exerciseModePoint)) {
    let normalized: ExerciseModeContribution;
    try {
      normalized = validateExerciseModeContribution(contribution.value, {
        expectedOwner: contribution.pluginId,
        contributionId: contribution.id,
      });
    } catch {
      continue;
    }
    if (seen.has(normalized.mode)) continue;
    seen.add(normalized.mode);
    modes.push(normalized);
    if (modes.length >= EXERCISE_MODE_MAX_CONTRACTS) break;
  }
  return Object.freeze(modes);
}

const FIRST_PARTY_MANIFEST: PluginManifest = {
  id: EXERCISE_MODE_PLUGIN_ID,
  name: 'Exercise modes',
  version: '1.0.0',
  description: 'Provides the built-in educational criteria for core attempt modes.',
  requirements: { ophinion: '*' },
  capabilities: [],
  entries: { server: 'exercise-modes.js' },
};

const FIRST_PARTY_ENTRY: PluginServerModule = {
  activate: (context) => {
    for (const contribution of FIRST_PARTY_EXERCISE_MODES) {
      context.contribute(
        exerciseModePoint,
        exerciseModeContributionId(contribution.mode),
        contribution,
      );
    }
  },
};

const inFlight = new WeakMap<PluginHost, Promise<void>>();

async function installAndEnable(host: PluginHost): Promise<void> {
  const installed = host
    .getSnapshot()
    .plugins.some((plugin) => plugin.id === EXERCISE_MODE_PLUGIN_ID);
  if (!installed) {
    try {
      await host.installBuiltin(FIRST_PARTY_MANIFEST, FIRST_PARTY_ENTRY);
    } catch (error) {
      if (!(error instanceof PluginError && error.code === 'duplicate_contribution')) throw error;
    }
  }
  const descriptor = await host.enable(EXERCISE_MODE_PLUGIN_ID);
  if (descriptor.status !== 'ready') {
    throw new PluginError(
      'activation_failed',
      'First-party exercise modes plugin failed to start.',
    );
  }
  const registered = new Set(exerciseModes(host).map((contribution) => contribution.mode));
  for (const expected of FIRST_PARTY_EXERCISE_MODES) {
    if (!registered.has(expected.mode)) {
      throw new PluginError('activation_failed', 'First-party exercise modes were not registered.');
    }
  }
}

/**
 * Installs and enables the bundled `exercise-modes` plugin with no capabilities or AI services.
 * Repeated and concurrent calls are idempotent for one host.
 */
export function registerFirstPartyExerciseModes(host: PluginHost): Promise<void> {
  const pending = inFlight.get(host);
  if (pending) return pending;
  const work = installAndEnable(host);
  inFlight.set(host, work);
  const clear = (): void => {
    if (inFlight.get(host) === work) inFlight.delete(host);
  };
  void work.then(clear, clear);
  return work;
}
