import { z } from 'zod';
import {
  PLUGIN_DESCRIPTION_MAX_LENGTH,
  PLUGIN_NAME_MAX_LENGTH,
  PLUGIN_VERSION_MAX_LENGTH,
  PluginCapabilitySchema,
  PluginIdSchema,
} from '@ophinion/protocol/plugin';

export const PLUGIN_MANIFEST_FILENAME = 'ophinion-plugin.json';
export const PLUGIN_ENTRY_PATH_MAX_LENGTH = 256;
export const PLUGIN_REQUIREMENT_RANGE_MAX_LENGTH = 128;

function hasForbiddenEntryPathCharacter(path: string): boolean {
  if (path.includes('\\') || path.includes(':') || path.includes('?') || path.includes('#')) {
    return true;
  }
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Entry paths must be non-empty relative paths that stay inside the plugin directory. */
export function validateEntryPath(path: string): boolean {
  if (path.length === 0 || path.length > PLUGIN_ENTRY_PATH_MAX_LENGTH) return false;
  if (path.startsWith('/')) return false;
  if (hasForbiddenEntryPathCharacter(path)) return false;
  return path
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '..' && segment !== '.');
}

export const PluginEntryPathSchema = z
  .string()
  .max(PLUGIN_ENTRY_PATH_MAX_LENGTH)
  .refine(validateEntryPath, {
    message: 'entry path must be a safe relative path inside the plugin directory',
  });

const capabilitiesSchema = z
  .array(PluginCapabilitySchema)
  .refine((capabilities) => new Set(capabilities).size === capabilities.length, {
    message: 'capabilities must be unique',
  });

export const PluginManifestSchema = z.object({
  id: PluginIdSchema,
  version: z.string().min(1).max(PLUGIN_VERSION_MAX_LENGTH),
  name: z.string().trim().min(1).max(PLUGIN_NAME_MAX_LENGTH).optional(),
  description: z.string().trim().min(1).max(PLUGIN_DESCRIPTION_MAX_LENGTH).optional(),
  requirements: z.object({
    ophinion: z.string().min(1).max(PLUGIN_REQUIREMENT_RANGE_MAX_LENGTH),
  }),
  capabilities: capabilitiesSchema,
  entries: z.object({
    server: PluginEntryPathSchema,
    client: PluginEntryPathSchema.optional(),
  }),
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;
