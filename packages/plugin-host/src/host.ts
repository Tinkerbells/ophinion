import {
  PLUGIN_CAPABILITIES,
  PluginManifestSchema,
  PluginError,
  copyPluginErrorInfo,
  toPluginErrorInfo,
  type PluginContribution,
  type PluginExtensionPoint,
  type PluginManifest,
} from '@ophinion/plugin-sdk';
import type {
  PluginCapability,
  PluginDescriptor,
  PluginErrorInfo,
  PluginHostSnapshot,
  PluginStatus,
} from '@ophinion/protocol/plugin';
import type { PluginServerModule } from '@ophinion/plugin-sdk/server';
import { resolve } from 'node:path';
import { loadPluginEntry, type PluginEntryLoader } from './entry-loader.js';
import { readPluginDirectory } from './manifest-loader.js';
import { PluginRuntime } from './runtime.js';

export interface PluginHostOptions {
  hostVersion: string;
  dataRoot: string;
  services?: ReadonlyMap<PluginCapability, unknown>;
  loadEntry?: PluginEntryLoader;
  activationTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  onError?: (error: unknown, pluginId: string) => void;
}

interface InstalledPlugin {
  source: { directory: string } | { builtin: PluginServerModule };
  manifest: PluginManifest;
  grants: Set<PluginCapability>;
  desiredEnabled: boolean;
  status: PluginStatus;
  error: PluginErrorInfo | null;
}

function describePlugin(plugin: InstalledPlugin): PluginDescriptor {
  const { manifest, grants, status, error } = plugin;
  return {
    id: manifest.id,
    name: manifest.name ?? manifest.id,
    version: manifest.version,
    ...(manifest.description !== undefined && { description: manifest.description }),
    requestedCapabilities: [...manifest.capabilities],
    grantedCapabilities: [...grants],
    status,
    error: error && copyPluginErrorInfo(error),
  };
}

export class PluginHost {
  private readonly runtime: PluginRuntime;
  private readonly plugins = new Map<string, InstalledPlugin>();
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, Promise<void>>();
  private closing?: Promise<void>;

  constructor(private readonly options: PluginHostOptions) {
    this.runtime = new PluginRuntime({
      dataRoot: resolve(options.dataRoot),
      services: options.services,
      loadEntry: options.loadEntry ?? loadPluginEntry,
      activationTimeoutMs: options.activationTimeoutMs ?? 5000,
      cleanupTimeoutMs: options.cleanupTimeoutMs ?? 2000,
      onError: (error, id) => this.report(error, id),
    });
  }

  getSnapshot(): PluginHostSnapshot {
    return { plugins: Array.from(this.plugins.values(), describePlugin) };
  }

  getContributions<T>(point: PluginExtensionPoint<T>): PluginContribution<T>[] {
    return this.runtime.getContributions(point);
  }

  subscribe(listener: () => void): () => void {
    this.assertOpen();
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Bundled entries follow the same activation, grant and teardown path as directory entries. */
  installBuiltin(input: PluginManifest, entry: PluginServerModule): Promise<PluginDescriptor> {
    const manifest = PluginManifestSchema.parse(input);
    return this.serialize(manifest.id, () => {
      if (this.plugins.has(manifest.id)) {
        throw new PluginError('duplicate_contribution', 'Plugin already installed.');
      }
      return this.install(manifest, { builtin: entry });
    });
  }

  private install(manifest: PluginManifest, source: InstalledPlugin['source']): PluginDescriptor {
    const plugin: InstalledPlugin = {
      source,
      manifest,
      grants: new Set(),
      desiredEnabled: false,
      status: 'disabled',
      error: null,
    };
    this.plugins.set(manifest.id, plugin);
    return this.publish(plugin);
  }

  async installDirectory(source: string): Promise<PluginDescriptor> {
    this.assertOpen();
    const directory = resolve(source);
    const candidate = await readPluginDirectory(directory, this.options.hostVersion);
    const id = candidate.manifest.id;
    const queued = this.pending.has(id);
    return this.serialize(id, async () => {
      // A queued candidate can change while waiting. Validate before touching the old activation.
      const { manifest, entryPath } = queued ? await this.readCurrent(directory, id) : candidate;
      const existing = this.plugins.get(id);
      if (!existing) return this.install(manifest, { directory });
      if ('builtin' in existing.source) {
        throw new PluginError('duplicate_contribution', 'Cannot replace a bundled plugin.');
      }
      await this.stop(existing);
      existing.source = { directory };
      return this.applyManifest(existing, manifest, entryPath);
    });
  }

  enable(id: string): Promise<PluginDescriptor> {
    return this.change(id, async (plugin) => {
      if (plugin.status === 'ready') return describePlugin(plugin);
      plugin.desiredEnabled = true;
      return this.refresh(plugin);
    });
  }

  disable(id: string): Promise<PluginDescriptor> {
    return this.change(id, async (plugin) => {
      plugin.desiredEnabled = false;
      await this.stop(plugin);
      return this.publish(plugin, 'disabled');
    });
  }

  reload(id: string): Promise<PluginDescriptor> {
    return this.change(id, async (plugin) => {
      await this.stop(plugin);
      return this.refresh(plugin);
    });
  }

  grantCapabilities(
    id: string,
    capabilities: readonly PluginCapability[],
  ): Promise<PluginDescriptor> {
    const requested = [...capabilities];
    return this.change(id, async (plugin) => {
      if (!requested.every((cap) => PLUGIN_CAPABILITIES.includes(cap))) {
        throw new PluginError('unsupported_capability', 'Unknown plugin capability.');
      }
      if (!requested.every((cap) => plugin.manifest.capabilities.includes(cap))) {
        throw new PluginError(
          'capability_not_requested',
          'The plugin did not request this capability.',
        );
      }
      for (const cap of requested) plugin.grants.add(cap);
      if (plugin.status === 'needs_consent' && this.hasConsent(plugin)) return this.refresh(plugin);
      return this.publish(plugin, plugin.status, plugin.error);
    });
  }

  revokeCapability(id: string, capability: PluginCapability): Promise<PluginDescriptor> {
    return this.change(id, async (plugin) => {
      if (!plugin.grants.delete(capability)) return describePlugin(plugin);
      if (plugin.desiredEnabled) {
        await this.stop(plugin);
        return this.publish(plugin, 'needs_consent');
      }
      return this.publish(plugin);
    });
  }

  remove(id: string): Promise<void> {
    return this.change(id, async (plugin) => {
      await this.stop(plugin);
      this.plugins.delete(id);
      this.notify(id);
    });
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    await Promise.all(this.pending.values());
    for (const plugin of this.plugins.values()) {
      await this.stop(plugin);
      plugin.status = 'disabled';
      plugin.error = null;
      this.notify(plugin.manifest.id);
    }
    this.listeners.clear();
  }

  private assertOpen(): void {
    if (this.closing) throw new PluginError('host_closed', 'Plugin host is closed.');
  }

  private change<T>(id: string, operation: (plugin: InstalledPlugin) => Promise<T>): Promise<T> {
    return this.serialize(id, () => {
      const plugin = this.plugins.get(id);
      if (!plugin) throw new PluginError('plugin_not_found', 'Plugin is not installed.');
      return operation(plugin);
    });
  }

  private async serialize<T>(id: string, operation: () => Promise<T> | T): Promise<T> {
    this.assertOpen();
    const previous = this.pending.get(id) ?? Promise.resolve();
    const { promise, resolve: release } = Promise.withResolvers<void>();
    this.pending.set(id, promise);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.pending.get(id) === promise) this.pending.delete(id);
    }
  }

  private async readCurrent(directory: string, id: string) {
    const candidate = await readPluginDirectory(directory, this.options.hostVersion);
    if (candidate.manifest.id !== id) {
      throw new PluginError('invalid_manifest', 'The plugin identifier has changed.');
    }
    return candidate;
  }

  // Check disk again before executing: an edited manifest can add a required capability.
  private async refresh(plugin: InstalledPlugin): Promise<PluginDescriptor> {
    try {
      if ('builtin' in plugin.source) {
        return this.applyManifest(plugin, plugin.manifest, plugin.source.builtin);
      }
      const { manifest, entryPath } = await this.readCurrent(
        plugin.source.directory,
        plugin.manifest.id,
      );
      return this.applyManifest(plugin, manifest, entryPath);
    } catch (error) {
      return this.failed(plugin, error);
    }
  }

  private hasConsent(plugin: InstalledPlugin): boolean {
    return plugin.manifest.capabilities.every((cap) => plugin.grants.has(cap));
  }

  private async applyManifest(
    plugin: InstalledPlugin,
    manifest: PluginManifest,
    entry: string | PluginServerModule,
  ): Promise<PluginDescriptor> {
    plugin.manifest = manifest;
    for (const cap of plugin.grants) {
      if (!manifest.capabilities.includes(cap)) plugin.grants.delete(cap);
    }
    if (!plugin.desiredEnabled) return this.publish(plugin, 'disabled');
    if (!this.hasConsent(plugin)) return this.publish(plugin, 'needs_consent');
    plugin.status = 'starting';
    plugin.error = null;
    this.notify(manifest.id);
    try {
      await this.runtime.start(manifest.id, entry, plugin.grants);
    } catch (error) {
      return this.failed(plugin, error);
    }
    return this.publish(plugin, 'ready');
  }

  private async stop(plugin: InstalledPlugin): Promise<void> {
    if (plugin.status !== 'ready') return;
    plugin.status = 'disabled';
    await this.runtime.stop(plugin.manifest.id);
  }

  private failed(plugin: InstalledPlugin, error: unknown): PluginDescriptor {
    this.report(error, plugin.manifest.id);
    return this.publish(plugin, 'failed', toPluginErrorInfo(error));
  }

  private publish(
    plugin: InstalledPlugin,
    status = plugin.status,
    error: PluginErrorInfo | null = null,
  ): PluginDescriptor {
    plugin.status = status;
    plugin.error = error;
    this.notify(plugin.manifest.id);
    return describePlugin(plugin);
  }

  private notify(id: string): void {
    // New subscriptions made inside a callback take effect on the next change.
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (cause) {
        this.report(new PluginError('listener_failed', 'Plugin observer failed.', { cause }), id);
      }
    }
  }

  private report(error: unknown, id: string): void {
    if (!this.options.onError) return console.error(id, error);
    try {
      this.options.onError(error, id);
    } catch (reporterError) {
      console.error(id, error, reporterError);
    }
  }
}
