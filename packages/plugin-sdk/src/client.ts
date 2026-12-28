import type { PluginCapability, PluginId } from '@ophinion/protocol/plugin';
import type { PluginExtensionPoint } from './extension-points.js';

import type { PluginCleanup } from './server.js';

export * from './learning-widget-client.js';
export * from './learning-widgets.js';

/** Reserved client context boundary for later UI integration; no loader or rendering here. */
export interface PluginClientContext {
  readonly pluginId: PluginId;
  readonly capabilities: ReadonlySet<PluginCapability>;
  contribute<T>(point: PluginExtensionPoint<T>, id: string, value: T): PluginCleanup;
}

export type PluginClientEntry = (
  context: PluginClientContext,
) => void | PluginCleanup | Promise<void | PluginCleanup>;
