import type { PluginId } from '@ophinion/protocol/plugin';
import { PluginError } from './plugin-error.js';

export const EXTENSION_POINT_NAME_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
export const CONTRIBUTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const CONTRIBUTION_ID_MAX_LENGTH = 64;

/**
 * Opaque typed token for an extension point. The phantom method carries `T` only in the type
 * system, like a sync descriptor's wire type; it is absent at runtime.
 */
export interface PluginExtensionPoint<T = unknown> {
  readonly name: string;
  __contribution?(value: T): void;
}

export type PluginExtensionPointValue<TPoint> = TPoint extends {
  __contribution?(value: infer T): void;
}
  ? T
  : never;

/** A contribution registered by a plugin, tagged with the owning plugin and a local id. */
export interface PluginContribution<T> {
  readonly pluginId: PluginId;
  readonly id: string;
  readonly value: T;
}

export function isValidExtensionPointName(name: string): boolean {
  return EXTENSION_POINT_NAME_PATTERN.test(name);
}

export function isValidContributionId(id: string): boolean {
  return (
    id.length > 0 && id.length <= CONTRIBUTION_ID_MAX_LENGTH && CONTRIBUTION_ID_PATTERN.test(id)
  );
}

export function defineExtensionPoint<T>(name: string): PluginExtensionPoint<T> {
  if (!isValidExtensionPointName(name)) {
    throw new PluginError('invalid_identifier', `Invalid extension point name: ${name}`);
  }
  return Object.freeze({ name });
}
