import { z } from 'zod';
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_DESCRIPTION_MAX_LENGTH,
  PLUGIN_ERROR_CODES,
  PLUGIN_ERROR_MESSAGE_MAX_LENGTH,
  PLUGIN_ID_MAX_LENGTH,
  PLUGIN_NAME_MAX_LENGTH,
  PLUGIN_STATUSES,
  PLUGIN_VERSION_MAX_LENGTH,
} from './descriptor.js';

// Plugin wire schemas stay structural (no transform/catch/preprocess) and ignore unknown object
// keys for forward compatibility. Required fields and discriminators are never guessed.

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const PluginIdSchema = z.string().max(PLUGIN_ID_MAX_LENGTH).regex(PLUGIN_ID_PATTERN);

export const PluginCapabilitySchema = z.enum(PLUGIN_CAPABILITIES);

export const PluginStatusSchema = z.enum(PLUGIN_STATUSES);

export const PluginErrorCodeSchema = z.enum(PLUGIN_ERROR_CODES);

export const PluginErrorInfoSchema = z.object({
  code: PluginErrorCodeSchema,
  message: z.string().min(1).max(PLUGIN_ERROR_MESSAGE_MAX_LENGTH),
  retryable: z.boolean(),
});

function uniqueCapabilitiesSchema() {
  return z
    .array(PluginCapabilitySchema)
    .refine((capabilities) => new Set(capabilities).size === capabilities.length, {
      message: 'capabilities must be unique',
    });
}

export const PluginDescriptorSchema = z
  .object({
    id: PluginIdSchema,
    name: z.string().min(1).max(PLUGIN_NAME_MAX_LENGTH),
    version: z.string().min(1).max(PLUGIN_VERSION_MAX_LENGTH),
    description: z.string().max(PLUGIN_DESCRIPTION_MAX_LENGTH).optional(),
    status: PluginStatusSchema,
    requestedCapabilities: uniqueCapabilitiesSchema(),
    grantedCapabilities: uniqueCapabilitiesSchema(),
    error: PluginErrorInfoSchema.nullable(),
  })
  .refine(
    (descriptor) => {
      const requested = new Set(descriptor.requestedCapabilities);
      return descriptor.grantedCapabilities.every((capability) => requested.has(capability));
    },
    { message: 'granted capabilities must be a subset of requested capabilities' },
  );

export const PluginHostSnapshotSchema = z.object({
  plugins: z.array(PluginDescriptorSchema),
});
