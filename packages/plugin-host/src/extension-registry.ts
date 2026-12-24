import {
  PluginError,
  isValidContributionId,
  isValidExtensionPointName,
  type PluginContribution,
  type PluginExtensionPoint,
} from '@ophinion/plugin-sdk';

/** Registration order within one activation; the runtime publishes the whole registry at once. */
export class ExtensionRegistry {
  private readonly points = new Map<string, Map<string, unknown>>();

  constructor(private readonly pluginId: string) {}

  add<T>(point: PluginExtensionPoint<T>, id: string, value: T): () => void {
    const { name } = point;
    if (!isValidExtensionPointName(name) || !isValidContributionId(id)) {
      throw new PluginError(
        'invalid_identifier',
        'Invalid extension point or contribution identifier.',
      );
    }
    let entries = this.points.get(name);
    if (!entries) {
      entries = new Map();
      this.points.set(name, entries);
    }
    if (entries.has(id))
      throw new PluginError('duplicate_contribution', 'Contribution already registered.');
    entries.set(id, value);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      entries.delete(id);
      if (!entries.size) this.points.delete(name);
    };
  }

  collect<T>(point: PluginExtensionPoint<T>, target: PluginContribution<T>[]): void {
    const entries = this.points.get(point.name);
    if (!entries) return;
    for (const [id, value] of entries)
      target.push({ pluginId: this.pluginId, id, value: value as T });
  }

  clear(): void {
    for (const entries of this.points.values()) entries.clear();
    this.points.clear();
  }
}
