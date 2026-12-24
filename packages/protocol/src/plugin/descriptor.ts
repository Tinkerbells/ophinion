// Zero-Zod plugin contract. Plugin hosts, clients and author tooling import this module at
// startup, so it must never import zod or any other runtime module. Wire schemas live in
// ./schemas.ts.

/** Stable plugin identifier. Validated by `PluginIdSchema` at manifest and wire boundaries. */
// Public contract name for plugin identifiers.
// eslint-disable-next-line sonarjs/redundant-type-aliases
export type PluginId = string;

export const PLUGIN_ID_MAX_LENGTH = 64;
export const PLUGIN_NAME_MAX_LENGTH = 128;
export const PLUGIN_VERSION_MAX_LENGTH = 64;
export const PLUGIN_DESCRIPTION_MAX_LENGTH = 1024;
export const PLUGIN_ERROR_MESSAGE_MAX_LENGTH = 1024;

/** Core service access only; generation does not authorize model tool calls. */
export const PLUGIN_CAPABILITIES = ['llm.generate', 'materials.extract'] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

/** Lifecycle states visible in plugin host snapshots. */
export const PLUGIN_STATUSES = [
  'disabled',
  'needs_consent',
  'starting',
  'ready',
  'failed',
] as const;

export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

/** Stable machine-readable plugin error codes. Tuple order is published. */
export const PLUGIN_ERROR_CODES = [
  'invalid_manifest',
  'invalid_entry',
  'entry_missing',
  'entry_load_failed',
  'incompatible_version',
  'unsupported_capability',
  'duplicate_capability',
  'invalid_identifier',
  'invalid_path',
  'plugin_not_found',
  'consent_required',
  'capability_not_requested',
  'capability_not_granted',
  'service_unavailable',
  'duplicate_contribution',
  'inactive_context',
  'activation_failed',
  'activation_timeout',
  'cleanup_failed',
  'cleanup_timeout',
  'host_closed',
  'listener_failed',
] as const;

export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

/** Status-safe error summary. Never carries stack traces or internal diagnostics. */
export interface PluginErrorInfo {
  code: PluginErrorCode;
  message: string;
  retryable: boolean;
}

export interface PluginDescriptor {
  id: PluginId;
  name: string;
  version: string;
  description?: string;
  status: PluginStatus;
  requestedCapabilities: PluginCapability[];
  grantedCapabilities: PluginCapability[];
  error: PluginErrorInfo | null;
}

export interface PluginHostSnapshot {
  plugins: PluginDescriptor[];
}

/** Fresh copy of an error summary so snapshot callers cannot mutate host state. */
export function copyPluginErrorInfo(error: PluginErrorInfo): PluginErrorInfo {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
  };
}

/** Fresh copy of a descriptor, including its capability arrays and error object. */
export function copyPluginDescriptor(descriptor: PluginDescriptor): PluginDescriptor {
  return {
    id: descriptor.id,
    name: descriptor.name,
    version: descriptor.version,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    status: descriptor.status,
    requestedCapabilities: [...descriptor.requestedCapabilities],
    grantedCapabilities: [...descriptor.grantedCapabilities],
    error: descriptor.error === null ? null : copyPluginErrorInfo(descriptor.error),
  };
}

/** Fresh copy of a host snapshot so snapshot callers cannot mutate host state. */
export function copyPluginHostSnapshot(snapshot: PluginHostSnapshot): PluginHostSnapshot {
  return {
    plugins: snapshot.plugins.map(copyPluginDescriptor),
  };
}
