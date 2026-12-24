import type { Stats } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import semver from 'semver';
import {
  PLUGIN_MANIFEST_FILENAME,
  PluginError,
  PluginManifestSchema,
  type PluginManifest,
} from '@ophinion/plugin-sdk';

const ALLOWED_SERVER_EXTENSIONS: readonly string[] = ['.js', '.mjs'];

function isContained(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveDirectoryRealPath(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (cause) {
    throw new PluginError('invalid_path', 'Plugin directory is not accessible', { cause });
  }
}

async function readManifest(rootReal: string): Promise<unknown> {
  const manifestPath = join(rootReal, PLUGIN_MANIFEST_FILENAME);
  let manifestReal: string;
  try {
    manifestReal = await realpath(manifestPath);
  } catch (cause) {
    throw new PluginError('invalid_manifest', 'Plugin manifest is missing or unreadable', {
      cause,
    });
  }
  if (!isContained(rootReal, manifestReal)) {
    throw new PluginError('invalid_path', 'Plugin manifest resolves outside the plugin directory');
  }
  let text: string;
  try {
    text = await readFile(manifestReal, 'utf8');
  } catch (cause) {
    throw new PluginError('invalid_manifest', 'Plugin manifest is missing or unreadable', {
      cause,
    });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new PluginError('invalid_manifest', 'Plugin manifest is not valid JSON', { cause });
  }
}

function parseManifest(raw: unknown): PluginManifest {
  const parsed = PluginManifestSchema.safeParse(raw);
  if (parsed.success) return parsed.data;

  const { issues } = parsed.error;
  const hasUnsupportedCapability = issues.some(
    (issue) =>
      issue.code === 'invalid_value' && issue.path.length === 2 && issue.path[0] === 'capabilities',
  );
  if (hasUnsupportedCapability) {
    throw new PluginError(
      'unsupported_capability',
      'Plugin manifest requests an unsupported capability',
      { cause: parsed.error },
    );
  }

  const hasDuplicateCapability = issues.some(
    (issue) =>
      issue.code === 'custom' && issue.path.length === 1 && issue.path[0] === 'capabilities',
  );
  if (hasDuplicateCapability) {
    throw new PluginError(
      'duplicate_capability',
      'Plugin manifest lists a capability more than once',
      { cause: parsed.error },
    );
  }

  throw new PluginError('invalid_manifest', 'Plugin manifest is invalid', {
    cause: parsed.error,
  });
}

function assertCompatible(manifest: PluginManifest, hostVersion: string): void {
  if (semver.valid(manifest.version) === null) {
    throw new PluginError('invalid_manifest', 'Plugin version is not a valid semantic version');
  }
  const range = manifest.requirements.ophinion.trim();
  if (range.length === 0 || semver.validRange(range) === null) {
    throw new PluginError('invalid_manifest', 'Plugin compatibility range is invalid');
  }
  if (semver.valid(hostVersion) === null) {
    throw new PluginError('incompatible_version', 'Host version is not a valid semantic version');
  }
  if (!semver.satisfies(hostVersion, range)) {
    throw new PluginError('incompatible_version', 'Plugin is incompatible with this host version');
  }
}

async function resolveServerEntry(rootReal: string, entryPath: string): Promise<string> {
  const candidate = resolve(rootReal, entryPath);
  let entryReal: string;
  try {
    entryReal = await realpath(candidate);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PluginError('entry_missing', 'Plugin server entry is missing', { cause });
    }
    throw new PluginError('invalid_entry', 'Plugin server entry is inaccessible', { cause });
  }
  if (!isContained(rootReal, entryReal)) {
    throw new PluginError(
      'invalid_path',
      'Plugin server entry resolves outside the plugin directory',
    );
  }

  let entryStats: Stats;
  try {
    entryStats = await stat(entryReal);
  } catch (cause) {
    throw new PluginError('entry_missing', 'Plugin server entry is missing', { cause });
  }
  if (!entryStats.isFile()) {
    throw new PluginError('invalid_entry', 'Plugin server entry is not a file');
  }
  if (!ALLOWED_SERVER_EXTENSIONS.includes(extname(entryReal))) {
    throw new PluginError('invalid_entry', 'Plugin server entry must be a .js or .mjs file');
  }
  return entryReal;
}

/**
 * Reads and validates a plugin directory: manifest schema, semver compatibility against the
 * injected host version, and a contained prebuilt `.js`/`.mjs` server entry. Client entries are
 * syntax-checked by the manifest schema only and are never resolved or imported here.
 */
export async function readPluginDirectory(
  directory: string,
  hostVersion: string,
): Promise<{ manifest: PluginManifest; entryPath: string }> {
  const rootReal = await resolveDirectoryRealPath(directory);
  const rawManifest = await readManifest(rootReal);
  const manifest = parseManifest(rawManifest);
  assertCompatible(manifest, hostVersion);
  const entryPath = await resolveServerEntry(rootReal, manifest.entries.server);
  return { manifest, entryPath };
}
