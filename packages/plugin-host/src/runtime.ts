import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginCapability } from '@ophinion/protocol/plugin';
import {
  EXERCISE_MODE_POINT_NAME,
  exerciseModeContributionId,
  LEARNING_WIDGET_POINT_NAME,
  learningWidgetReference,
  PluginError,
  validateExerciseModeContribution,
  validateLearningWidgetContribution,
  type ExerciseModeContribution,
  type LearningWidgetContribution,
  type PluginContribution,
  type PluginExtensionPoint,
} from '@ophinion/plugin-sdk';
import type {
  PluginCleanup,
  PluginServerContext,
  PluginServerModule,
} from '@ophinion/plugin-sdk/server';
import type { PluginEntryLoader } from './entry-loader.js';
import { ExtensionRegistry } from './extension-registry.js';

export interface RuntimeOptions {
  dataRoot: string;
  services?: ReadonlyMap<PluginCapability, unknown>;
  loadEntry: PluginEntryLoader;
  activationTimeoutMs: number;
  cleanupTimeoutMs: number;
  onError: (error: unknown, pluginId: string) => void;
}

const learningWidgetPointRef: PluginExtensionPoint<LearningWidgetContribution> = {
  name: LEARNING_WIDGET_POINT_NAME,
};
const exerciseModePointRef: PluginExtensionPoint<ExerciseModeContribution> = {
  name: EXERCISE_MODE_POINT_NAME,
};

interface Activation {
  readonly id: string;
  readonly contributions: ExtensionRegistry;
  readonly controller: AbortController;
  phase: 'starting' | 'ready' | 'stopped';
  cleanup?: PluginCleanup;
}

async function bounded<T>(work: Promise<T>, ms: number, timeout: PluginError): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(reject, ms, timeout);
  try {
    return await Promise.race([work, promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Each activation owns its registrations. Only completed activations are visible. */
export class PluginRuntime {
  private readonly active = new Map<string, Activation>();

  constructor(private readonly options: RuntimeOptions) {}

  getContributions<T>(point: PluginExtensionPoint<T>): PluginContribution<T>[] {
    const result: PluginContribution<T>[] = [];
    for (const activation of this.active.values()) {
      activation.contributions.collect(point, result);
    }
    return result;
  }

  async start(
    id: string,
    entry: string | PluginServerModule,
    grants: ReadonlySet<PluginCapability>,
  ): Promise<void> {
    const activation: Activation = {
      id,
      phase: 'starting',
      contributions: new ExtensionRegistry(id),
      controller: new AbortController(),
    };
    const context = this.context(activation, new Set(grants));
    const timeout = new PluginError('activation_timeout', 'Plugin activation timed out.');
    const work = this.activate(entry, activation, context);
    try {
      const cleanup = await bounded(work, this.options.activationTimeoutMs, timeout);
      if (typeof cleanup === 'function') activation.cleanup = cleanup;
      activation.phase = 'ready';
      this.active.set(id, activation);
    } catch (error) {
      this.retire(activation);
      if (error === timeout) {
        // A timeout cannot cancel arbitrary plugin code. Dispose late results without
        // touching a later activation that happens to use the same plugin id.
        void work.then(
          (cleanup) => (typeof cleanup === 'function' ? this.cleanup(id, cleanup) : undefined),
          (cause) => this.report(cause, id),
        );
      }
      throw error;
    }
  }

  async stop(id: string): Promise<void> {
    const activation = this.active.get(id);
    if (!activation) return;
    this.active.delete(id);
    this.retire(activation);
    if (activation.cleanup) await this.cleanup(id, activation.cleanup);
  }

  private report(error: unknown, id: string): void {
    try {
      this.options.onError(error, id);
    } catch (reporterError) {
      console.error(id, error, reporterError);
    }
  }

  private retire(activation: Activation): void {
    activation.phase = 'stopped';
    activation.contributions.clear();
    activation.controller.abort();
  }

  private async activate(
    source: string | PluginServerModule,
    activation: Activation,
    context: PluginServerContext,
  ): Promise<void | PluginCleanup> {
    try {
      await mkdir(context.dataDir, { recursive: true });
    } catch (cause) {
      throw new PluginError('activation_failed', 'Could not create plugin data directory.', {
        cause,
      });
    }
    if (activation.phase !== 'starting') return;
    let entry: PluginServerModule;
    try {
      entry = typeof source === 'string' ? await this.options.loadEntry(source) : source;
    } catch (cause) {
      if (cause instanceof PluginError && cause.code === 'invalid_entry') {
        throw new PluginError('invalid_entry', 'Invalid plugin entry.', { cause });
      }
      if (cause instanceof PluginError && cause.code === 'entry_missing') {
        throw new PluginError('entry_missing', 'Plugin entry is missing.', { cause });
      }
      throw new PluginError('entry_load_failed', 'Plugin entry could not be loaded', { cause });
    }
    if (activation.phase !== 'starting') return;
    if (typeof entry?.activate !== 'function') {
      throw new PluginError(
        'invalid_entry',
        'Plugin server entry must export an activate function',
      );
    }
    let cleanup;
    try {
      cleanup = await entry.activate(context);
    } catch (cause) {
      throw new PluginError('activation_failed', 'Plugin activation failed', { cause });
    }
    if (cleanup !== undefined && typeof cleanup !== 'function') {
      throw new PluginError(
        'invalid_entry',
        'Activation must return a cleanup function or nothing.',
      );
    }
    return cleanup;
  }

  private context(
    activation: Activation,
    grants: ReadonlySet<PluginCapability>,
  ): PluginServerContext {
    return {
      pluginId: activation.id,
      dataDir: join(this.options.dataRoot, activation.id),
      capabilities: new Set(grants),
      signal: activation.controller.signal,
      requireService: <T>(capability: PluginCapability): T => {
        if (activation.phase === 'stopped')
          throw new PluginError('inactive_context', 'Plugin has stopped.');
        if (!grants.has(capability))
          throw new PluginError('capability_not_granted', 'Capability not granted.');
        const service = this.options.services?.get(capability);
        if (service === undefined)
          throw new PluginError('service_unavailable', 'Core service unavailable.');
        return service as T;
      },
      contribute: (point, id, value) => {
        if (activation.phase !== 'starting')
          throw new PluginError('inactive_context', 'Registration requires an activating plugin.');
        if (point.name === LEARNING_WIDGET_POINT_NAME) {
          return this.addLearningWidget(activation, point, id, value);
        }
        if (point.name === EXERCISE_MODE_POINT_NAME) {
          return this.addExerciseMode(activation, point, id, value);
        }
        return activation.contributions.add(point, id, value);
      },
    };
  }

  private addLearningWidget<T>(
    activation: Activation,
    point: PluginExtensionPoint<T>,
    id: string,
    value: T,
  ): PluginCleanup {
    const normalized = validateLearningWidgetContribution(value, {
      expectedOwner: activation.id,
      contributionId: id,
    });
    if (this.hasLearningWidgetReference(activation, learningWidgetReference(normalized))) {
      throw new PluginError(
        'duplicate_contribution',
        'Learning widget identity is already registered.',
      );
    }
    return activation.contributions.add(
      point as PluginExtensionPoint<LearningWidgetContribution>,
      id,
      normalized,
    );
  }

  private addExerciseMode<T>(
    activation: Activation,
    point: PluginExtensionPoint<T>,
    id: string,
    value: T,
  ): PluginCleanup {
    const normalized = validateExerciseModeContribution(value, {
      expectedOwner: activation.id,
      contributionId: id,
    });
    if (this.hasExerciseMode(activation, normalized.mode)) {
      throw new PluginError('duplicate_contribution', 'Exercise mode is already registered.');
    }
    return activation.contributions.add(
      point as PluginExtensionPoint<ExerciseModeContribution>,
      exerciseModeContributionId(normalized.mode),
      normalized,
    );
  }

  private hasLearningWidgetReference(activation: Activation, reference: string): boolean {
    const check = (registry: ExtensionRegistry): boolean => {
      const contributions: PluginContribution<LearningWidgetContribution>[] = [];
      registry.collect(learningWidgetPointRef, contributions);
      return contributions.some((entry) => learningWidgetReference(entry.value) === reference);
    };
    for (const active of this.active.values()) {
      if (check(active.contributions)) return true;
    }
    return check(activation.contributions);
  }

  private hasExerciseMode(activation: Activation, mode: ExerciseModeContribution['mode']): boolean {
    const check = (registry: ExtensionRegistry): boolean => {
      const contributions: PluginContribution<ExerciseModeContribution>[] = [];
      registry.collect(exerciseModePointRef, contributions);
      return contributions.some((entry) => entry.value.mode === mode);
    };
    for (const active of this.active.values()) {
      if (check(active.contributions)) return true;
    }
    return check(activation.contributions);
  }

  private async cleanup(id: string, cleanup: PluginCleanup): Promise<void> {
    const timeout = new PluginError('cleanup_timeout', 'Plugin cleanup timed out.');
    try {
      await bounded(Promise.resolve().then(cleanup), this.options.cleanupTimeoutMs, timeout);
    } catch (cause) {
      const error =
        cause === timeout
          ? timeout
          : new PluginError('cleanup_failed', 'Plugin cleanup failed', { cause });
      this.report(error, id);
    }
  }
}
