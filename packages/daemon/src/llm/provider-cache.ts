// Bounded non-secret cache of the last known provider status, capabilities and model catalog.
// Restored entries are stale display state; secrets, host paths, environment dumps and raw
// provider bodies never enter this file.

import { join } from 'node:path';
import {
  HARNESS_PERMISSION_TIERS,
  LLM_CATALOG_MAX_MODELS,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_TIMESTAMP_MAX_LENGTH,
  PROVIDER_STATUSES,
  TOOL_CATEGORIES,
  type CatalogModel,
  type HarnessPermissionTier,
  type ModelPricing,
  type ProviderCapabilities,
  type ProviderCatalog,
  type ProviderStatus,
  type ProviderStatusInfo,
  type ToolCategory,
} from '@ophinion/protocol/llm/descriptor';
import {
  atomicWriteText,
  compareStrings,
  createNodeFileSystem,
  isNotFoundError,
  type ErrorReporter,
  type FileSystemPort,
} from './secrets.js';

export const PROVIDER_CACHE_VERSION = 1;
export const PROVIDER_CACHE_FILE = 'provider-cache.json';
export const MAX_PROVIDER_CACHE_ENTRIES = 256;
export const MAX_PROVIDER_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_FINGERPRINT_LENGTH = 128;
const MAX_THINKING_OPTIONS = 64;
const STATUS_KEYS: Record<string, true> = { state: true, diagnostic: true };
const CAPABILITY_KEYS: Record<string, true> = {
  structuredOutput: true,
  streaming: true,
  reasoningStream: true,
  vision: true,
  toolCalling: true,
  harnessTools: true,
  coreMcpTools: true,
  isolatedMcpTools: true,
  webTools: true,
  toolCategories: true,
  permissionTiers: true,
  usageReporting: true,
  costReporting: true,
  modelDiscovery: true,
};
const MODEL_KEYS: Record<string, true> = {
  id: true,
  label: true,
  contextWindow: true,
  maxOutputTokens: true,
  supportsTools: true,
  supportsStructuredOutput: true,
  supportsVision: true,
  thinkingOptions: true,
  pricing: true,
};
const PRICING_KEYS: Record<string, true> = { inputPerMillion: true, outputPerMillion: true };
const CATALOG_KEYS: Record<string, true> = { models: true, fetchedAt: true, stale: true };
const ENTRY_KEYS: Record<string, true> = {
  configId: true,
  fingerprint: true,
  status: true,
  capabilities: true,
  catalog: true,
  checkedAt: true,
  catalogDiagnostic: true,
};
const DOCUMENT_KEYS: Record<string, true> = { version: true, entries: true };

export interface CachedProviderSnapshot {
  configId: string;
  fingerprint: string;
  status: ProviderStatusInfo;
  capabilities: ProviderCapabilities;
  /** Last known discovered catalog (raw, before manual/hidden curation). */
  catalog: ProviderCatalog;
  checkedAt: string;
  catalogDiagnostic?: string;
}

export interface ProviderSnapshotCachePort {
  get(configId: string, fingerprint: string): CachedProviderSnapshot | undefined;
  put(entry: CachedProviderSnapshot): void;
  remove(configId: string): void;
  flush(): Promise<void>;
}

export interface ProviderSnapshotCacheOptions {
  dataDir: string;
  fs?: FileSystemPort;
  errorReporter?: ErrorReporter;
  now?: () => Date;
  directoryName?: string;
  fileName?: string;
  maxEntries?: number;
  maxBytes?: number;
}

interface ProviderCacheDocument {
  version: typeof PROVIDER_CACHE_VERSION;
  entries: CachedProviderSnapshot[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: Record<string, true>,
): boolean {
  for (const key of Object.keys(record)) {
    if (allowed[key] !== true) return false;
  }
  return true;
}

function isBoundedString(value: unknown, maxLength: number, nonBlank = true): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    (!nonBlank || value.trim().length > 0) &&
    !value.includes('\u0000')
  );
}

function boundedText(value: string, maxLength: number): string {
  let result = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const isControl =
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    result += isControl ? ' ' : character;
  }
  return result.trim().slice(0, maxLength);
}

function parseStatus(raw: unknown): ProviderStatusInfo | undefined {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, STATUS_KEYS)) return undefined;
  if (
    typeof raw.state !== 'string' ||
    !(PROVIDER_STATUSES as readonly string[]).includes(raw.state)
  ) {
    return undefined;
  }
  const status: ProviderStatusInfo = { state: raw.state as ProviderStatus };
  if (raw.diagnostic !== undefined) {
    if (!isBoundedString(raw.diagnostic, LLM_DIAGNOSTIC_MAX_LENGTH, false)) return undefined;
    status.diagnostic = raw.diagnostic;
  }
  return status;
}

function normalizeEnumList<T extends string>(raw: unknown, allowed: readonly T[]): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > allowed.length) return undefined;
  const seen = new Set<T>();
  for (const item of raw) {
    if (typeof item !== 'string' || !(allowed as readonly string[]).includes(item))
      return undefined;
    seen.add(item as T);
  }
  return allowed.filter((item) => seen.has(item));
}

function parseCapabilities(raw: unknown): ProviderCapabilities | undefined {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, CAPABILITY_KEYS)) return undefined;
  for (const key of [
    'structuredOutput',
    'streaming',
    'vision',
    'toolCalling',
    'harnessTools',
    'coreMcpTools',
    'usageReporting',
    'costReporting',
    'modelDiscovery',
  ] as const) {
    if (typeof raw[key] !== 'boolean') return undefined;
  }
  if (raw.webTools !== undefined && typeof raw.webTools !== 'boolean') return undefined;
  if (raw.reasoningStream !== undefined && typeof raw.reasoningStream !== 'boolean') {
    return undefined;
  }
  if (raw.isolatedMcpTools !== undefined && typeof raw.isolatedMcpTools !== 'boolean') {
    return undefined;
  }
  const toolCategories = normalizeEnumList<ToolCategory>(raw.toolCategories, TOOL_CATEGORIES);
  const permissionTiers = normalizeEnumList<HarnessPermissionTier>(
    raw.permissionTiers,
    HARNESS_PERMISSION_TIERS,
  );
  if (toolCategories === undefined || permissionTiers === undefined) return undefined;
  const capabilities: ProviderCapabilities = {
    structuredOutput: raw.structuredOutput as boolean,
    streaming: raw.streaming as boolean,
    ...(raw.reasoningStream === true ? { reasoningStream: true } : {}),
    vision: raw.vision as boolean,
    toolCalling: raw.toolCalling as boolean,
    harnessTools: raw.harnessTools as boolean,
    coreMcpTools: raw.coreMcpTools as boolean,
    ...(raw.isolatedMcpTools !== undefined
      ? { isolatedMcpTools: raw.isolatedMcpTools as boolean }
      : {}),
    ...(raw.webTools !== undefined ? { webTools: raw.webTools } : {}),
    toolCategories,
    permissionTiers,
    usageReporting: raw.usageReporting as boolean,
    costReporting: raw.costReporting as boolean,
    modelDiscovery: raw.modelDiscovery as boolean,
  };
  return capabilities;
}

function parsePricing(raw: unknown): ModelPricing | undefined | null {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, PRICING_KEYS)) return null;
  const pricing: ModelPricing = {};
  for (const key of ['inputPerMillion', 'outputPerMillion'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    pricing[key] = value;
  }
  return pricing;
}

function readOptionalModelInt(
  raw: Record<string, unknown>,
  key: 'contextWindow' | 'maxOutputTokens',
): number | null | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function readOptionalModelBoolean(
  raw: Record<string, unknown>,
  key: 'supportsStructuredOutput' | 'supportsVision',
): boolean | null | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : null;
}

function parseThinkingOptions(raw: unknown): string[] | null {
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_THINKING_OPTIONS ||
    !raw.every((entry) => typeof entry === 'string' && isBoundedString(entry, LLM_LABEL_MAX_LENGTH))
  ) {
    return null;
  }
  return [...(raw as string[])];
}

function applyOptionalModelFields(raw: Record<string, unknown>, model: CatalogModel): boolean {
  for (const key of ['contextWindow', 'maxOutputTokens'] as const) {
    const value = readOptionalModelInt(raw, key);
    if (value === null) return false;
    if (value !== undefined) model[key] = value;
  }
  for (const key of ['supportsStructuredOutput', 'supportsVision'] as const) {
    const value = readOptionalModelBoolean(raw, key);
    if (value === null) return false;
    if (value !== undefined) model[key] = value;
  }
  return true;
}

function parseCatalogModel(raw: unknown): CatalogModel | undefined {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, MODEL_KEYS)) return undefined;
  if (!isBoundedString(raw.id, LLM_MODEL_ID_MAX_LENGTH)) return undefined;
  if (!isBoundedString(raw.label, LLM_LABEL_MAX_LENGTH)) return undefined;
  if (typeof raw.supportsTools !== 'boolean') return undefined;
  const model: CatalogModel = {
    id: raw.id,
    label: raw.label,
    supportsTools: raw.supportsTools,
  };
  if (!applyOptionalModelFields(raw, model)) return undefined;
  if (raw.thinkingOptions !== undefined) {
    const thinking = parseThinkingOptions(raw.thinkingOptions);
    if (thinking === null) return undefined;
    model.thinkingOptions = thinking;
  }
  if (raw.pricing !== undefined) {
    const pricing = parsePricing(raw.pricing);
    if (pricing === null || pricing === undefined) return undefined;
    model.pricing = pricing;
  }
  return model;
}

function parseCatalog(raw: unknown): ProviderCatalog | undefined {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, CATALOG_KEYS)) return undefined;
  if (!Array.isArray(raw.models) || raw.models.length > LLM_CATALOG_MAX_MODELS) return undefined;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw.models) {
    const model = parseCatalogModel(entry);
    if (model === undefined || seen.has(model.id)) return undefined;
    seen.add(model.id);
    models.push(model);
  }
  const catalog: ProviderCatalog = { models };
  if (raw.fetchedAt !== undefined) {
    if (!isBoundedString(raw.fetchedAt, LLM_TIMESTAMP_MAX_LENGTH)) return undefined;
    catalog.fetchedAt = raw.fetchedAt;
  }
  if (raw.stale !== undefined) {
    if (typeof raw.stale !== 'boolean') return undefined;
    catalog.stale = raw.stale;
  }
  return catalog;
}

function parseEntry(raw: unknown): CachedProviderSnapshot | undefined {
  if (!isPlainRecord(raw) || !rejectUnknownKeys(raw, ENTRY_KEYS)) return undefined;
  if (!isBoundedString(raw.configId, LLM_ID_MAX_LENGTH)) return undefined;
  if (!isBoundedString(raw.fingerprint, MAX_FINGERPRINT_LENGTH)) return undefined;
  if (!isBoundedString(raw.checkedAt, LLM_TIMESTAMP_MAX_LENGTH)) return undefined;
  const status = parseStatus(raw.status);
  const capabilities = parseCapabilities(raw.capabilities);
  const catalog = parseCatalog(raw.catalog);
  if (status === undefined || capabilities === undefined || catalog === undefined) return undefined;
  const entry: CachedProviderSnapshot = {
    configId: raw.configId,
    fingerprint: raw.fingerprint,
    status,
    capabilities,
    catalog,
    checkedAt: raw.checkedAt,
  };
  if (raw.catalogDiagnostic !== undefined) {
    if (!isBoundedString(raw.catalogDiagnostic, LLM_DIAGNOSTIC_MAX_LENGTH, false)) return undefined;
    entry.catalogDiagnostic = raw.catalogDiagnostic;
  }
  return entry;
}

function sanitizeEntry(entry: CachedProviderSnapshot): CachedProviderSnapshot | undefined {
  const status: ProviderStatusInfo = { state: entry.status.state };
  if (entry.status.diagnostic !== undefined) {
    const diagnostic = boundedText(entry.status.diagnostic, LLM_DIAGNOSTIC_MAX_LENGTH);
    if (diagnostic.length > 0) status.diagnostic = diagnostic;
  }
  const capabilities = parseCapabilities(entry.capabilities);
  const catalog = parseCatalog({
    ...entry.catalog,
    models: entry.catalog.models.slice(0, LLM_CATALOG_MAX_MODELS),
  });
  if (capabilities === undefined || catalog === undefined) return undefined;
  const sanitized: CachedProviderSnapshot = {
    configId: entry.configId,
    fingerprint: entry.fingerprint,
    status,
    capabilities,
    catalog,
    checkedAt: entry.checkedAt,
  };
  if (entry.catalogDiagnostic !== undefined) {
    const diagnostic = boundedText(entry.catalogDiagnostic, LLM_DIAGNOSTIC_MAX_LENGTH);
    if (diagnostic.length > 0) sanitized.catalogDiagnostic = diagnostic;
  }
  return parseEntry(sanitized);
}

function cloneEntry(entry: CachedProviderSnapshot): CachedProviderSnapshot {
  return {
    configId: entry.configId,
    fingerprint: entry.fingerprint,
    status: {
      state: entry.status.state,
      ...(entry.status.diagnostic !== undefined ? { diagnostic: entry.status.diagnostic } : {}),
    },
    capabilities: {
      ...entry.capabilities,
      toolCategories: [...entry.capabilities.toolCategories],
      permissionTiers: [...entry.capabilities.permissionTiers],
    },
    catalog: {
      models: entry.catalog.models.map((model) => ({
        id: model.id,
        label: model.label,
        supportsTools: model.supportsTools,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
        ...(model.supportsStructuredOutput !== undefined
          ? { supportsStructuredOutput: model.supportsStructuredOutput }
          : {}),
        ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
        ...(model.thinkingOptions !== undefined
          ? { thinkingOptions: [...model.thinkingOptions] }
          : {}),
        ...(model.pricing !== undefined ? { pricing: { ...model.pricing } } : {}),
      })),
      ...(entry.catalog.fetchedAt !== undefined ? { fetchedAt: entry.catalog.fetchedAt } : {}),
      ...(entry.catalog.stale !== undefined ? { stale: entry.catalog.stale } : {}),
    },
    checkedAt: entry.checkedAt,
    ...(entry.catalogDiagnostic !== undefined
      ? { catalogDiagnostic: entry.catalogDiagnostic }
      : {}),
  };
}

function parseDocument(text: string, maxEntries: number): Map<string, CachedProviderSnapshot> {
  const parsed: unknown = JSON.parse(text);
  if (!isPlainRecord(parsed) || !rejectUnknownKeys(parsed, DOCUMENT_KEYS)) {
    throw new Error('Provider cache has an unsupported shape');
  }
  if (parsed.version !== PROVIDER_CACHE_VERSION) {
    throw new Error('Provider cache version is not supported');
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length > maxEntries) {
    throw new Error('Provider cache entries exceed the configured bound');
  }
  const entries = new Map<string, CachedProviderSnapshot>();
  for (const rawEntry of parsed.entries) {
    const entry = parseEntry(rawEntry);
    if (entry === undefined || entries.has(entry.configId)) {
      throw new Error('Provider cache contains an invalid entry');
    }
    entries.set(entry.configId, entry);
  }
  return entries;
}

function serializeDocument(entries: ReadonlyMap<string, CachedProviderSnapshot>): string {
  const sorted = [...entries.values()]
    .map(cloneEntry)
    .sort((a, b) => compareStrings(a.configId, b.configId));
  const document: ProviderCacheDocument = { version: PROVIDER_CACHE_VERSION, entries: sorted };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** File-backed bounded provider snapshot cache written atomically under `<dataDir>/llm`. */
export class ProviderSnapshotCache implements ProviderSnapshotCachePort {
  private readonly fs: FileSystemPort;
  private readonly filePath: string;
  private readonly reportError: ErrorReporter;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CachedProviderSnapshot>();
  private loaded = false;
  private queueTail: Promise<void> = Promise.resolve();
  private persistQueued = false;

  constructor(options: ProviderSnapshotCacheOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new RangeError('Provider cache data directory is required');
    }
    const maxEntries = options.maxEntries ?? MAX_PROVIDER_CACHE_ENTRIES;
    const maxBytes = options.maxBytes ?? MAX_PROVIDER_CACHE_BYTES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError('maxBytes must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.fs = options.fs ?? createNodeFileSystem();
    this.reportError = options.errorReporter ?? (() => undefined);
    this.filePath = join(
      options.dataDir,
      options.directoryName ?? 'llm',
      options.fileName ?? PROVIDER_CACHE_FILE,
    );
  }

  get path(): string {
    return this.filePath;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Loads the cache; corrupt, oversized or unreadable files are reported and ignored. */
  async load(): Promise<void> {
    try {
      const metadata = await this.fs.stat(this.filePath);
      if (typeof metadata.size === 'number' && metadata.size > this.maxBytes) {
        this.entries.clear();
        this.loaded = true;
        this.reportError(
          new Error('Provider cache exceeds the configured byte bound'),
          'provider-cache:parse',
        );
        return;
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        this.entries.clear();
        this.loaded = true;
        return;
      }
      // Fall through to readFile so unreadable files are reported consistently.
    }
    let text: string;
    try {
      text = await this.fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      this.entries.clear();
      this.loaded = true;
      if (!isNotFoundError(error)) this.reportError(error, 'provider-cache:read');
      return;
    }
    try {
      if (Buffer.byteLength(text, 'utf8') > this.maxBytes) {
        throw new Error('Provider cache exceeds the configured byte bound');
      }
      const entries = parseDocument(text, this.maxEntries);
      this.entries.clear();
      for (const [configId, entry] of entries) this.entries.set(configId, entry);
    } catch (error) {
      this.entries.clear();
      this.reportError(error, 'provider-cache:parse');
    }
    this.loaded = true;
  }

  get(configId: string, fingerprint: string): CachedProviderSnapshot | undefined {
    const entry = this.entries.get(configId);
    if (entry === undefined || entry.fingerprint !== fingerprint) return undefined;
    return cloneEntry(entry);
  }

  list(): CachedProviderSnapshot[] {
    return [...this.entries.values()].map(cloneEntry);
  }

  put(entry: CachedProviderSnapshot): void {
    const sanitized = sanitizeEntry(entry);
    if (sanitized === undefined) {
      this.reportError(new Error('Provider cache entry is invalid'), 'provider-cache:entry');
      return;
    }
    if (!this.entries.has(sanitized.configId) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(sanitized.configId, sanitized);
    this.schedulePersist();
  }

  remove(configId: string): void {
    if (!this.entries.delete(configId)) return;
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.queueTail;
  }

  private schedulePersist(): void {
    if (this.persistQueued) return;
    this.persistQueued = true;
    const run = this.queueTail.then(async () => {
      this.persistQueued = false;
      await this.writeDocument();
    });
    this.queueTail = run.catch((error: unknown) => {
      this.reportError(error, 'provider-cache:write');
    });
  }

  private async writeDocument(): Promise<void> {
    let content = serializeDocument(this.entries);
    while (Buffer.byteLength(content, 'utf8') > this.maxBytes && this.entries.size > 0) {
      const firstKey = this.entries.keys().next().value;
      if (firstKey === undefined) break;
      const first = this.entries.get(firstKey);
      if (this.entries.size > 1) {
        this.entries.delete(firstKey);
      } else if (first !== undefined && first.catalog.models.length > 0) {
        const keep = Math.floor(first.catalog.models.length / 2);
        first.catalog = { ...first.catalog, models: first.catalog.models.slice(0, keep) };
      } else {
        this.entries.delete(firstKey);
      }
      content = serializeDocument(this.entries);
    }
    await atomicWriteText(this.fs, this.filePath, content, {
      mode: 0o600,
      errorReporter: this.reportError,
    });
  }
}
