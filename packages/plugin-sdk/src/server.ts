import type { PluginCapability, PluginId } from '@ophinion/protocol/plugin';
import type { PluginExtensionPoint } from './extension-points.js';

export type PluginCleanup = () => void | Promise<void>;

/** Host-provided server context scoped to one plugin activation. */
export interface PluginServerContext {
  readonly pluginId: PluginId;
  readonly dataDir: string;
  readonly capabilities: ReadonlySet<PluginCapability>;
  /**
   * Activation lifetime signal: aborts once when this activation retires, before cleanup runs.
   * A plugin that relies on it must require a host version whose contract provides it.
   */
  readonly signal: AbortSignal;
  requireService<T>(capability: PluginCapability): T;
  contribute<T>(point: PluginExtensionPoint<T>, id: string, value: T): PluginCleanup;
}

export type PluginServerEntry = (
  context: PluginServerContext,
) => void | PluginCleanup | Promise<void | PluginCleanup>;

// Public contract name used by server entry modules.
// eslint-disable-next-line sonarjs/redundant-type-aliases
export type PluginActivate = PluginServerEntry;

/** Shape of a prebuilt server entry module imported by the plugin host. */
export interface PluginServerModule {
  activate: PluginActivate;
}
