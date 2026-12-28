import { createHash } from 'node:crypto';
import {
  HARNESS_PERMISSION_TIERS,
  LLM_CATALOG_MAX_MODELS,
  LLM_DIAGNOSTIC_MAX_LENGTH,
  LLM_HIDDEN_MODELS_MAX_COUNT,
  LLM_ID_MAX_LENGTH,
  LLM_KEY_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MANUAL_MODELS_MAX_COUNT,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_MCP_SECRETS_MAX_KEYS,
  LLM_SETTINGS_MAX_KEYS,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  LLM_TIMESTAMP_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  PROVIDER_STATUSES,
  TOOL_CATEGORIES,
  type CatalogModel,
  type HarnessPermissionTier,
  type LlmErrorCode,
  type ModelPricing,
  type ProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfig,
  type ProviderConfigField,
  type ProviderConfigSnapshot,
  type ProviderConfigValue,
  type ProviderConsents,
  type ProviderManualModel,
  type ProviderModelCuration,
  type ProviderStatus,
  type ProviderStatusInfo,
  type ProviderToolPolicy,
  type ProviderTypeMetadata,
  type ToolCategory,
} from '@ophinion/protocol/llm/descriptor';
import type { ProviderSnapshotCachePort } from './provider-cache.js';
import { compareStrings, type ErrorReporter } from './secrets.js';

export const MAX_PROVIDER_REGISTRATIONS = 128;
export const MAX_PROVIDER_CONFIGS = 256;
const MAX_VALIDATION_ISSUES = 64;
const MAX_SECRET_FIELDS = LLM_MCP_SECRETS_MAX_KEYS;
const PROVIDER_TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;

export type ConfigIssueCode =
  | 'required'
  | 'invalid_type'
  | 'invalid_option'
  | 'out_of_range'
  | 'too_long'
  | 'too_many'
  | 'malformed_command'
  | 'unknown_field'
  | 'secret_in_settings'
  | 'duplicate'
  | 'not_registered'
  | 'malformed'
  | 'custom';

export interface ConfigValidationIssue {
  field: string;
  code: ConfigIssueCode;
  message: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  issues: ConfigValidationIssue[];
}

export interface ProviderAdapterDeps {
  now: () => Date;
  reportError: ErrorReporter;
}

/** Minimal adapter seam used by the registry; full adapters implement this plus transport details. */
export interface ProviderProbeResult {
  status: ProviderStatusInfo;
  capabilities?: ProviderCapabilities;
  /** Discovered catalog returned by the same bounded probe when available. */
  catalog?: ProviderCatalog;
}

export interface ProviderAdapter {
  capabilities(config: ProviderConfig): ProviderCapabilities;
  status(config: ProviderConfig): Promise<ProviderStatusInfo>;
  listCatalog(config: ProviderConfig, options?: { refresh?: boolean }): Promise<ProviderCatalog>;
  /** Optional combined probe; reused so harness auth probes and discovery share one process. */
  probe?(config: ProviderConfig): Promise<ProviderProbeResult>;
}

export interface ProviderTypeRegistration {
  type: string;
  label: string;
  configFields: readonly ProviderConfigField[];
  validateConfig?: (config: ProviderConfig) => ConfigValidationResult;
  createAdapter: (config: ProviderConfig, deps: ProviderAdapterDeps) => ProviderAdapter;
}

export type ProviderSecretPresence = (configId: string, field: string) => boolean;

export interface ProviderRegistryOptions {
  maxRegistrations?: number;
  maxConfigs?: number;
  now?: () => Date;
  reportError?: ErrorReporter;
  secretPresence?: ProviderSecretPresence;
  consents?: (config: ProviderConfig) => ProviderConsents;
  redact?: (text: string) => string;
  cache?: ProviderSnapshotCachePort;
}

export class ProviderRegistryError extends Error {
  readonly code: LlmErrorCode;
  readonly issues?: ConfigValidationIssue[];

  constructor(
    code: LlmErrorCode,
    message: string,
    options?: { issues?: ConfigValidationIssue[]; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderRegistryError';
    this.code = code;
    if (options?.issues !== undefined) this.issues = options.issues;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigValue(value: unknown): value is ProviderConfigValue {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function isNonBlank(value: string): boolean {
  return value.trim().length > 0;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function issue(field: string, code: ConfigIssueCode, message: string): ConfigValidationIssue {
  return { field, code, message };
}

function boundedIssues(issues: ConfigValidationIssue[]): ConfigValidationIssue[] {
  return issues.length > MAX_VALIDATION_ISSUES ? issues.slice(0, MAX_VALIDATION_ISSUES) : issues;
}

function resultFrom(issues: ConfigValidationIssue[]): ConfigValidationResult {
  const bounded = boundedIssues(issues);
  return { valid: bounded.length === 0, issues: bounded };
}

function validateConfigValueShape(value: unknown, field: string): ConfigValidationIssue[] {
  if (typeof value === 'string') {
    return value.length > LLM_SETTINGS_STRING_MAX_LENGTH
      ? [issue(field, 'too_long', `${field} exceeds ${LLM_SETTINGS_STRING_MAX_LENGTH} characters`)]
      : [];
  }
  if (typeof value === 'boolean') return [];
  if (typeof value === 'number') {
    return Number.isFinite(value) ? [] : [issue(field, 'invalid_type', `${field} must be finite`)];
  }
  return [issue(field, 'invalid_type', `${field} must be a string, number or boolean`)];
}

function validateToolsPolicyShape(input: unknown): ConfigValidationIssue[] {
  if (!isPlainRecord(input)) {
    return [issue('tools', 'invalid_type', 'tools must be an object')];
  }
  const issues: ConfigValidationIssue[] = [];
  for (const key of Object.keys(input)) {
    if (key !== 'enabled' && key !== 'disabledTools') {
      issues.push(issue(`tools.${key}`, 'unknown_field', `tools.${key} is not a supported field`));
    }
  }
  if (typeof input.enabled !== 'boolean') {
    issues.push(issue('tools.enabled', 'invalid_type', 'tools.enabled must be a boolean'));
  }
  if (!Array.isArray(input.disabledTools)) {
    issues.push(
      issue('tools.disabledTools', 'invalid_type', 'tools.disabledTools must be an array'),
    );
  } else {
    if (input.disabledTools.length > LLM_TOOL_LIST_MAX_COUNT) {
      issues.push(
        issue(
          'tools.disabledTools',
          'too_many',
          `tools.disabledTools may contain at most ${LLM_TOOL_LIST_MAX_COUNT} entries`,
        ),
      );
    }
    const seen = new Set<string>();
    input.disabledTools.slice(0, LLM_TOOL_LIST_MAX_COUNT + 1).forEach((name, index) => {
      const field = `tools.disabledTools[${index}]`;
      if (typeof name !== 'string' || name.length === 0 || name.length > LLM_TOOL_NAME_MAX_LENGTH) {
        issues.push(
          issue(field, 'invalid_type', `${field} must be a non-empty tool name of bounded length`),
        );
        return;
      }
      if (seen.has(name)) {
        issues.push(issue(field, 'duplicate', `${field} duplicates another disabled tool`));
        return;
      }
      seen.add(name);
    });
  }
  return issues;
}

const CONFIG_KEYS = new Set([
  'id',
  'type',
  'label',
  'enabled',
  'settings',
  'tools',
  'models',
  'updatedAt',
]);
const CURATION_KEYS = new Set(['manual', 'hidden']);
const MANUAL_MODEL_KEYS = new Set([
  'id',
  'label',
  'contextWindow',
  'maxOutputTokens',
  'supportsTools',
  'supportsStructuredOutput',
  'supportsVision',
  'thinkingOptions',
  'pricing',
]);
const PRICING_KEYS = new Set(['inputPerMillion', 'outputPerMillion']);

function validateConfigIdentity(
  input: Record<string, unknown>,
  issues: ConfigValidationIssue[],
): void {
  if (
    typeof input.id !== 'string' ||
    input.id.length === 0 ||
    input.id.length > LLM_ID_MAX_LENGTH ||
    !isNonBlank(input.id)
  ) {
    issues.push(
      issue('id', 'invalid_type', `id must be a non-empty string up to ${LLM_ID_MAX_LENGTH}`),
    );
  }
  if (
    typeof input.type !== 'string' ||
    input.type.length === 0 ||
    input.type.length > LLM_ID_MAX_LENGTH ||
    !PROVIDER_TYPE_PATTERN.test(input.type)
  ) {
    issues.push(issue('type', 'invalid_type', 'type must be lowercase kebab-case'));
  }
  if (
    typeof input.label !== 'string' ||
    input.label.length === 0 ||
    input.label.length > LLM_LABEL_MAX_LENGTH ||
    !isNonBlank(input.label)
  ) {
    issues.push(
      issue(
        'label',
        'invalid_type',
        `label must be a non-empty string up to ${LLM_LABEL_MAX_LENGTH}`,
      ),
    );
  }
  if (typeof input.enabled !== 'boolean') {
    issues.push(issue('enabled', 'invalid_type', 'enabled must be a boolean'));
  }
  if (input.updatedAt !== undefined && !isValidTimestamp(input.updatedAt)) {
    issues.push(issue('updatedAt', 'invalid_type', 'updatedAt must be a bounded timestamp'));
  }
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= LLM_TIMESTAMP_MAX_LENGTH;
}

function validateSettingsShape(settings: unknown): ConfigValidationIssue[] {
  if (!isPlainRecord(settings)) {
    return [issue('settings', 'invalid_type', 'settings must be an object')];
  }
  const entries = Object.entries(settings);
  if (entries.length > LLM_SETTINGS_MAX_KEYS) {
    return [
      issue(
        'settings',
        'too_many',
        `settings may contain at most ${LLM_SETTINGS_MAX_KEYS} entries`,
      ),
    ];
  }
  const issues: ConfigValidationIssue[] = [];
  for (const [key, value] of entries) {
    const field = `settings.${key}`;
    if (key.length === 0 || key.length > LLM_KEY_MAX_LENGTH || key.includes('\u0000')) {
      issues.push(issue(field, 'invalid_type', `${field} key is malformed`));
      continue;
    }
    issues.push(...validateConfigValueShape(value, field));
  }
  return issues;
}

function isValidManualText(value: unknown, maxLength: number): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    isNonBlank(value) &&
    !hasControlCharacters(value)
  );
}

function validateManualModelMetadata(
  raw: Record<string, unknown>,
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  for (const key of ['contextWindow', 'maxOutputTokens'] as const) {
    const value = raw[key];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    ) {
      issues.push(
        issue(`${prefix}.${key}`, 'invalid_type', `${prefix}.${key} must be a positive integer`),
      );
    }
  }
  for (const key of ['supportsTools', 'supportsStructuredOutput', 'supportsVision'] as const) {
    const value = raw[key];
    if (value !== undefined && typeof value !== 'boolean') {
      issues.push(issue(`${prefix}.${key}`, 'invalid_type', `${prefix}.${key} must be a boolean`));
    }
  }
  if (raw.thinkingOptions === undefined) return;
  const options = raw.thinkingOptions;
  if (!Array.isArray(options) || options.length > 64) {
    issues.push(
      issue(
        `${prefix}.thinkingOptions`,
        'invalid_type',
        `${prefix}.thinkingOptions must be an array of at most 64 entries`,
      ),
    );
  } else if (!options.every((entry) => isValidManualText(entry, LLM_LABEL_MAX_LENGTH))) {
    issues.push(
      issue(
        `${prefix}.thinkingOptions`,
        'invalid_type',
        `${prefix}.thinkingOptions contains a malformed entry`,
      ),
    );
  }
}

function validateManualModelPricing(
  raw: Record<string, unknown>,
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  if (raw.pricing === undefined) return;
  if (!isPlainRecord(raw.pricing)) {
    issues.push(issue(`${prefix}.pricing`, 'invalid_type', `${prefix}.pricing must be an object`));
    return;
  }
  for (const key of Object.keys(raw.pricing)) {
    if (!PRICING_KEYS.has(key)) {
      issues.push(
        issue(
          `${prefix}.pricing.${key}`,
          'unknown_field',
          `${prefix}.pricing.${key} is unsupported`,
        ),
      );
    }
  }
  for (const key of ['inputPerMillion', 'outputPerMillion'] as const) {
    const value = raw.pricing[key];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    ) {
      issues.push(
        issue(
          `${prefix}.pricing.${key}`,
          'invalid_type',
          `${prefix}.pricing.${key} must be a non-negative finite number`,
        ),
      );
    }
  }
}

function validateManualModelEntry(
  raw: unknown,
  index: number,
  issues: ConfigValidationIssue[],
): void {
  const prefix = `models.manual[${index}]`;
  if (!isPlainRecord(raw)) {
    issues.push(issue(prefix, 'invalid_type', `${prefix} must be an object`));
    return;
  }
  for (const key of Object.keys(raw)) {
    if (!MANUAL_MODEL_KEYS.has(key)) {
      issues.push(issue(`${prefix}.${key}`, 'unknown_field', `${prefix}.${key} is unsupported`));
    }
  }
  if (!isValidManualText(raw.id, LLM_MODEL_ID_MAX_LENGTH)) {
    issues.push(
      issue(
        `${prefix}.id`,
        'invalid_type',
        `${prefix}.id must be a non-empty model id up to ${LLM_MODEL_ID_MAX_LENGTH}`,
      ),
    );
  }
  if (raw.label !== undefined && !isValidManualText(raw.label, LLM_LABEL_MAX_LENGTH)) {
    issues.push(
      issue(`${prefix}.label`, 'invalid_type', `${prefix}.label must be a non-empty label`),
    );
  }
  validateManualModelMetadata(raw, prefix, issues);
  validateManualModelPricing(raw, prefix, issues);
}

function validateManualModels(raw: unknown, issues: ConfigValidationIssue[]): void {
  if (!Array.isArray(raw)) {
    issues.push(issue('models.manual', 'invalid_type', 'models.manual must be an array'));
    return;
  }
  if (raw.length > LLM_MANUAL_MODELS_MAX_COUNT) {
    issues.push(
      issue(
        'models.manual',
        'too_many',
        `models.manual may contain at most ${LLM_MANUAL_MODELS_MAX_COUNT} entries`,
      ),
    );
  }
  const seen = new Set<string>();
  raw.slice(0, LLM_MANUAL_MODELS_MAX_COUNT + 1).forEach((entry, index) => {
    validateManualModelEntry(entry, index, issues);
    if (!isPlainRecord(entry) || typeof entry.id !== 'string') return;
    if (seen.has(entry.id)) {
      issues.push(
        issue(`models.manual[${index}].id`, 'duplicate', 'manual model ids must be unique'),
      );
    }
    seen.add(entry.id);
  });
}

function validateHiddenModels(raw: unknown, issues: ConfigValidationIssue[]): Set<string> {
  const seen = new Set<string>();
  if (!Array.isArray(raw)) {
    issues.push(issue('models.hidden', 'invalid_type', 'models.hidden must be an array'));
    return seen;
  }
  if (raw.length > LLM_HIDDEN_MODELS_MAX_COUNT) {
    issues.push(
      issue(
        'models.hidden',
        'too_many',
        `models.hidden may contain at most ${LLM_HIDDEN_MODELS_MAX_COUNT} entries`,
      ),
    );
  }
  raw.slice(0, LLM_HIDDEN_MODELS_MAX_COUNT + 1).forEach((entry, index) => {
    const field = `models.hidden[${index}]`;
    if (!isValidManualText(entry, LLM_MODEL_ID_MAX_LENGTH)) {
      issues.push(issue(field, 'invalid_type', `${field} must be a valid model id`));
      return;
    }
    if (seen.has(entry)) {
      issues.push(issue(field, 'duplicate', `${field} duplicates another hidden model id`));
    }
    seen.add(entry);
  });
  return seen;
}

function validateModelCuration(
  raw: unknown,
  settings: unknown,
  issues: ConfigValidationIssue[],
): void {
  if (raw === undefined) return;
  if (!isPlainRecord(raw)) {
    issues.push(issue('models', 'invalid_type', 'models must be an object'));
    return;
  }
  for (const key of Object.keys(raw)) {
    if (!CURATION_KEYS.has(key)) {
      issues.push(issue(`models.${key}`, 'unknown_field', `models.${key} is unsupported`));
    }
  }
  validateManualModels(raw.manual, issues);
  const seenHidden = validateHiddenModels(raw.hidden, issues);
  const defaultModel = isPlainRecord(settings) ? settings.model : undefined;
  if (
    typeof defaultModel === 'string' &&
    isNonBlank(defaultModel) &&
    (seenHidden.has(defaultModel) || seenHidden.has(defaultModel.trim()))
  ) {
    issues.push(
      issue('models.hidden', 'invalid_option', 'The configured default model cannot be hidden'),
    );
  }
}

function cloneManualModel(model: ProviderManualModel): ProviderManualModel {
  const clone: ProviderManualModel = { id: model.id };
  if (model.label !== undefined) clone.label = model.label;
  if (model.contextWindow !== undefined) clone.contextWindow = model.contextWindow;
  if (model.maxOutputTokens !== undefined) clone.maxOutputTokens = model.maxOutputTokens;
  if (model.supportsTools !== undefined) clone.supportsTools = model.supportsTools;
  if (model.supportsStructuredOutput !== undefined) {
    clone.supportsStructuredOutput = model.supportsStructuredOutput;
  }
  if (model.supportsVision !== undefined) clone.supportsVision = model.supportsVision;
  if (model.thinkingOptions !== undefined) clone.thinkingOptions = [...model.thinkingOptions];
  if (model.pricing !== undefined) clone.pricing = { ...model.pricing };
  return clone;
}

function cloneModelCuration(curation: ProviderModelCuration): ProviderModelCuration {
  return {
    manual: curation.manual.map(cloneManualModel),
    hidden: [...curation.hidden],
  };
}

function parseManualModelValue(entry: unknown): ProviderManualModel | undefined {
  if (!isPlainRecord(entry) || typeof entry.id !== 'string') return undefined;
  const model: ProviderManualModel = { id: entry.id };
  if (typeof entry.label === 'string') model.label = entry.label;
  if (typeof entry.contextWindow === 'number') model.contextWindow = entry.contextWindow;
  if (typeof entry.maxOutputTokens === 'number') model.maxOutputTokens = entry.maxOutputTokens;
  if (typeof entry.supportsTools === 'boolean') model.supportsTools = entry.supportsTools;
  if (typeof entry.supportsStructuredOutput === 'boolean') {
    model.supportsStructuredOutput = entry.supportsStructuredOutput;
  }
  if (typeof entry.supportsVision === 'boolean') model.supportsVision = entry.supportsVision;
  if (Array.isArray(entry.thinkingOptions)) {
    model.thinkingOptions = entry.thinkingOptions.filter(
      (value): value is string => typeof value === 'string',
    );
  }
  if (isPlainRecord(entry.pricing)) {
    const pricing: ModelPricing = {};
    if (typeof entry.pricing.inputPerMillion === 'number') {
      pricing.inputPerMillion = entry.pricing.inputPerMillion;
    }
    if (typeof entry.pricing.outputPerMillion === 'number') {
      pricing.outputPerMillion = entry.pricing.outputPerMillion;
    }
    model.pricing = pricing;
  }
  return cloneManualModel(model);
}

function parseModelCurationValue(raw: unknown): ProviderModelCuration | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const manualRaw = Array.isArray(raw.manual) ? raw.manual : [];
  const hiddenRaw = Array.isArray(raw.hidden) ? raw.hidden : [];
  const manual: ProviderManualModel[] = [];
  for (const entry of manualRaw) {
    const model = parseManualModelValue(entry);
    if (model !== undefined) manual.push(model);
  }
  const hidden = hiddenRaw.filter((entry): entry is string => typeof entry === 'string');
  return { manual, hidden: [...hidden] };
}

/** Field-independent structural validation of an untrusted provider configuration value. */
export function validateProviderConfigShape(input: unknown): ConfigValidationIssue[] {
  if (!isPlainRecord(input)) {
    return [issue('config', 'malformed', 'Provider configuration must be an object')];
  }
  const issues: ConfigValidationIssue[] = [];
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.has(key)) {
      issues.push(issue(key, 'unknown_field', `${key} is not a supported configuration field`));
    }
  }
  validateConfigIdentity(input, issues);
  issues.push(...validateSettingsShape(input.settings));
  issues.push(...validateToolsPolicyShape(input.tools));
  validateModelCuration(input.models, input.settings, issues);
  return issues;
}

function validateFieldBaseDefinition(field: ProviderConfigField, prefix: string): string | null {
  if (
    typeof field.key !== 'string' ||
    field.key.length === 0 ||
    field.key.length > LLM_KEY_MAX_LENGTH
  ) {
    return `${prefix}.key must be a non-empty string up to ${LLM_KEY_MAX_LENGTH}`;
  }
  if (field.key.includes('\u0000') || field.key.trim().length === 0) {
    return `${prefix}.key is malformed`;
  }
  if (
    typeof field.label !== 'string' ||
    field.label.length === 0 ||
    field.label.length > LLM_LABEL_MAX_LENGTH
  ) {
    return `${prefix}.label must be a non-empty string up to ${LLM_LABEL_MAX_LENGTH}`;
  }
  if (
    field.description !== undefined &&
    (typeof field.description !== 'string' || field.description.length > LLM_DIAGNOSTIC_MAX_LENGTH)
  ) {
    return `${prefix}.description must be a bounded string`;
  }
  if (
    field.placeholder !== undefined &&
    (typeof field.placeholder !== 'string' ||
      field.placeholder.length > LLM_SETTINGS_STRING_MAX_LENGTH)
  ) {
    return `${prefix}.placeholder must be a bounded string`;
  }
  if (field.required !== undefined && typeof field.required !== 'boolean') {
    return `${prefix}.required must be a boolean`;
  }
  if (field.visibleWhen === undefined) return null;
  if (
    typeof field.visibleWhen.field !== 'string' ||
    field.visibleWhen.field.length === 0 ||
    field.visibleWhen.field.length > LLM_KEY_MAX_LENGTH ||
    field.visibleWhen.field.trim().length === 0 ||
    !isConfigValue(field.visibleWhen.equals) ||
    (typeof field.visibleWhen.equals === 'string' &&
      field.visibleWhen.equals.length > LLM_SETTINGS_STRING_MAX_LENGTH)
  ) {
    return `${prefix}.visibleWhen is malformed`;
  }
  return null;
}

function validateTextFieldDefinition(
  field: Extract<ProviderConfigField, { kind: 'text' }>,
  prefix: string,
): string | null {
  if (
    field.defaultValue !== undefined &&
    (typeof field.defaultValue !== 'string' ||
      field.defaultValue.length > LLM_SETTINGS_STRING_MAX_LENGTH)
  ) {
    return `${prefix}.defaultValue must be a bounded string`;
  }
  return null;
}

function validateCommandFieldDefinition(
  field: Extract<ProviderConfigField, { kind: 'command' }>,
  prefix: string,
): string | null {
  if (
    field.defaultValue !== undefined &&
    (typeof field.defaultValue !== 'string' ||
      field.defaultValue.length > LLM_SETTINGS_STRING_MAX_LENGTH ||
      !isNonBlank(field.defaultValue) ||
      hasControlCharacters(field.defaultValue))
  ) {
    return `${prefix}.defaultValue must be a valid command`;
  }
  return null;
}

function validateToggleFieldDefinition(
  field: Extract<ProviderConfigField, { kind: 'toggle' }>,
  prefix: string,
): string | null {
  if (field.defaultValue !== undefined && typeof field.defaultValue !== 'boolean') {
    return `${prefix}.defaultValue must be a boolean`;
  }
  return null;
}

function validateNumberFieldDefinition(
  field: Extract<ProviderConfigField, { kind: 'number' }>,
  prefix: string,
): string | null {
  for (const [name, value] of [
    ['min', field.min],
    ['max', field.max],
    ['step', field.step],
    ['defaultValue', field.defaultValue],
  ] as const) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      return `${prefix}.${name} must be finite`;
    }
  }
  if (field.step !== undefined && field.step <= 0) return `${prefix}.step must be positive`;
  if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
    return `${prefix}.min must not exceed max`;
  }
  if (
    field.defaultValue !== undefined &&
    ((field.min !== undefined && field.defaultValue < field.min) ||
      (field.max !== undefined && field.defaultValue > field.max))
  ) {
    return `${prefix}.defaultValue must be within min/max`;
  }
  return null;
}

function validateSelectFieldDefinition(
  field: Extract<ProviderConfigField, { kind: 'select' }>,
  prefix: string,
): string | null {
  if (
    !Array.isArray(field.options) ||
    field.options.length === 0 ||
    field.options.length > LLM_TOOL_LIST_MAX_COUNT
  ) {
    return `${prefix}.options must contain between 1 and ${LLM_TOOL_LIST_MAX_COUNT} entries`;
  }
  const seen = new Set<string>();
  for (const option of field.options) {
    if (
      typeof option.value !== 'string' ||
      option.value.length === 0 ||
      option.value.length > LLM_SETTINGS_STRING_MAX_LENGTH ||
      typeof option.label !== 'string' ||
      option.label.length === 0 ||
      option.label.length > LLM_LABEL_MAX_LENGTH
    ) {
      return `${prefix}.options contains a malformed option`;
    }
    if (seen.has(option.value)) return `${prefix}.options contains a duplicate value`;
    seen.add(option.value);
  }
  if (
    field.defaultValue !== undefined &&
    (typeof field.defaultValue !== 'string' || !seen.has(field.defaultValue))
  ) {
    return `${prefix}.defaultValue must match an option value`;
  }
  return null;
}

function validateFieldDefinition(field: ProviderConfigField, index: number): string | null {
  const prefix = `configFields[${index}]`;
  if (!isPlainRecord(field)) return `${prefix} must be an object`;
  const baseProblem = validateFieldBaseDefinition(field, prefix);
  if (baseProblem) return baseProblem;
  switch (field.kind) {
    case 'text':
      return validateTextFieldDefinition(field, prefix);
    case 'secret':
      return null;
    case 'command':
      return validateCommandFieldDefinition(field, prefix);
    case 'toggle':
      return validateToggleFieldDefinition(field, prefix);
    case 'number':
      return validateNumberFieldDefinition(field, prefix);
    case 'select':
      return validateSelectFieldDefinition(field, prefix);
    default:
      return `${prefix}.kind is not supported`;
  }
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- preserves declared keys without internal props
function cloneConfigField(field: ProviderConfigField): ProviderConfigField {
  const base = {
    kind: field.kind,
    key: field.key,
    label: field.label,
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
    ...(field.visibleWhen !== undefined
      ? { visibleWhen: { field: field.visibleWhen.field, equals: field.visibleWhen.equals } }
      : {}),
  };
  switch (field.kind) {
    case 'text':
      return {
        ...base,
        kind: 'text',
        ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      };
    case 'secret':
      return { ...base, kind: 'secret' };
    case 'command':
      return {
        ...base,
        kind: 'command',
        ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      };
    case 'toggle':
      return {
        ...base,
        kind: 'toggle',
        ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      };
    case 'number':
      return {
        ...base,
        kind: 'number',
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
        ...(field.step !== undefined ? { step: field.step } : {}),
        ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      };
    case 'select':
      return {
        ...base,
        kind: 'select',
        options: field.options.map((option) => ({ ...option })),
        ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      };
  }
}

function effectiveValue(
  settings: Record<string, ProviderConfigValue>,
  fields: readonly ProviderConfigField[],
  key: string,
): ProviderConfigValue | undefined {
  if (Object.hasOwn(settings, key)) return settings[key];
  const field = fields.find((entry) => entry.key === key);
  return field && field.kind !== 'secret' ? field.defaultValue : undefined;
}

function validateTextFieldValue(
  name: string,
  value: ProviderConfigValue,
  issues: ConfigValidationIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(issue(name, 'invalid_type', `${name} must be a string`));
  } else if (value.length > LLM_SETTINGS_STRING_MAX_LENGTH) {
    issues.push(
      issue(name, 'too_long', `${name} exceeds ${LLM_SETTINGS_STRING_MAX_LENGTH} characters`),
    );
  }
}

function validateCommandFieldValue(
  name: string,
  value: ProviderConfigValue,
  issues: ConfigValidationIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(issue(name, 'invalid_type', `${name} must be a string`));
  } else if (
    value.length > LLM_SETTINGS_STRING_MAX_LENGTH ||
    !isNonBlank(value) ||
    hasControlCharacters(value)
  ) {
    issues.push(issue(name, 'malformed_command', `${name} must be a valid command`));
  }
}

function validateSelectFieldValue(
  field: Extract<ProviderConfigField, { kind: 'select' }>,
  name: string,
  value: ProviderConfigValue,
  issues: ConfigValidationIssue[],
): void {
  if (typeof value !== 'string') {
    issues.push(issue(name, 'invalid_type', `${name} must be a string`));
  } else if (!field.options.some((option) => option.value === value)) {
    issues.push(issue(name, 'invalid_option', `${name} is not one of the allowed options`));
  }
}

function validateNumberFieldValue(
  field: Extract<ProviderConfigField, { kind: 'number' }>,
  name: string,
  value: ProviderConfigValue,
  issues: ConfigValidationIssue[],
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push(issue(name, 'invalid_type', `${name} must be a finite number`));
  } else if (
    (field.min !== undefined && value < field.min) ||
    (field.max !== undefined && value > field.max)
  ) {
    issues.push(issue(name, 'out_of_range', `${name} is outside the allowed range`));
  }
}

function validateFieldValue(
  field: ProviderConfigField,
  value: ProviderConfigValue,
  issues: ConfigValidationIssue[],
): void {
  const name = `settings.${field.key}`;
  switch (field.kind) {
    case 'text':
      validateTextFieldValue(name, value, issues);
      return;
    case 'command':
      validateCommandFieldValue(name, value, issues);
      return;
    case 'select':
      validateSelectFieldValue(field, name, value, issues);
      return;
    case 'toggle':
      if (typeof value !== 'boolean') {
        issues.push(issue(name, 'invalid_type', `${name} must be a boolean`));
      }
      return;
    case 'number':
      validateNumberFieldValue(field, name, value, issues);
      return;
    case 'secret':
      issues.push(
        issue(name, 'secret_in_settings', `${name} is a secret and must be stored separately`),
      );
      return;
  }
}

export interface ValidateConfigFieldsOptions {
  secretPresence?: ProviderSecretPresence;
  fields?: readonly ProviderConfigField[];
}

function validateConfiguredSetting(
  field: ProviderConfigField,
  key: string,
  value: unknown,
  issues: ConfigValidationIssue[],
): void {
  const name = `settings.${key}`;
  issues.push(...validateConfigValueShape(value, name));
  if (!isConfigValue(value)) return;
  if (field.kind === 'secret') {
    issues.push(
      issue(name, 'secret_in_settings', `${name} is a secret and must be stored separately`),
    );
    return;
  }
  validateFieldValue(field, value, issues);
}

function validateSettingsEntries(
  settings: Record<string, ProviderConfigValue>,
  fieldByKey: ReadonlyMap<string, ProviderConfigField>,
  issues: ConfigValidationIssue[],
): void {
  for (const [key, value] of Object.entries(settings)) {
    const field = fieldByKey.get(key);
    if (!field) {
      issues.push(issue(`settings.${key}`, 'unknown_field', `settings.${key} is not supported`));
      continue;
    }
    validateConfiguredSetting(field, key, value, issues);
  }
}

function isFieldActive(
  field: ProviderConfigField,
  settings: Record<string, ProviderConfigValue>,
  fields: readonly ProviderConfigField[],
): boolean {
  if (field.visibleWhen === undefined) return true;
  return effectiveValue(settings, fields, field.visibleWhen.field) === field.visibleWhen.equals;
}

function validateRequiredField(
  config: ProviderConfig,
  field: ProviderConfigField,
  active: boolean,
  settings: Record<string, ProviderConfigValue>,
  options: ValidateConfigFieldsOptions | undefined,
  issues: ConfigValidationIssue[],
): void {
  const fieldName = `settings.${field.key}`;
  const required = field.required === true && active;
  if (field.kind === 'secret') {
    const present = options?.secretPresence?.(config.id, field.key) ?? false;
    if (required && config.enabled && !present) {
      issues.push(issue(fieldName, 'required', `${fieldName} is required`));
    }
    return;
  }
  if (!Object.hasOwn(settings, field.key)) {
    if (required) issues.push(issue(fieldName, 'required', `${fieldName} is required`));
    return;
  }
  if (!required) return;
  const value = settings[field.key];
  if (
    (field.kind === 'text' || field.kind === 'command') &&
    typeof value === 'string' &&
    !isNonBlank(value)
  ) {
    issues.push(issue(fieldName, 'required', `${fieldName} must not be blank`));
  }
}

function validateFieldRequirements(
  config: ProviderConfig,
  fields: readonly ProviderConfigField[],
  settings: Record<string, ProviderConfigValue>,
  options: ValidateConfigFieldsOptions | undefined,
  issues: ConfigValidationIssue[],
): void {
  for (const field of fields) {
    const active = isFieldActive(field, settings, fields);
    validateRequiredField(config, field, active, settings, options, issues);
  }
}

/** Validates configuration settings against declarative fields. */
export function validateProviderConfigFields(
  config: ProviderConfig,
  fields: readonly ProviderConfigField[],
  options?: ValidateConfigFieldsOptions,
): ConfigValidationResult {
  const issues: ConfigValidationIssue[] = [];
  const fieldByKey = new Map<string, ProviderConfigField>();
  for (const field of fields) fieldByKey.set(field.key, field);
  validateSettingsEntries(config.settings, fieldByKey, issues);
  validateFieldRequirements(config, fields, config.settings, options, issues);
  return resultFrom(issues);
}

function normalizeCapabilityList<T extends string>(
  values: readonly T[] | undefined,
  allowed: readonly T[],
): T[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<T>();
  for (const item of values) {
    if (allowed.includes(item)) seen.add(item);
  }
  return allowed.filter((item) => seen.has(item));
}

export function emptyProviderCapabilities(): ProviderCapabilities {
  return {
    structuredOutput: false,
    streaming: false,
    vision: false,
    toolCalling: false,
    harnessTools: false,
    coreMcpTools: false,
    webTools: false,
    toolCategories: [],
    permissionTiers: [],
    usageReporting: false,
    costReporting: false,
    modelDiscovery: false,
  };
}

/** Derives effective capabilities from the adapter declaration, catalog and provider tool policy. */
export function deriveProviderCapabilities(
  base: ProviderCapabilities,
  config?: ProviderConfig,
  catalog?: ProviderCatalog,
): ProviderCapabilities {
  let toolCalling = base.toolCalling === true;
  let structuredOutput = base.structuredOutput === true;
  let vision = base.vision === true;
  const models = catalog?.models ?? [];
  if (models.length > 0) {
    if (!models.some((model) => model.supportsTools === true)) toolCalling = false;
    if (!models.some((model) => model.supportsStructuredOutput !== false)) structuredOutput = false;
    if (!models.some((model) => model.supportsVision !== false)) vision = false;
  }
  let harnessTools = base.harnessTools === true;
  let coreMcpTools = base.coreMcpTools === true;
  let webTools = base.webTools === true;
  let toolCategories = normalizeCapabilityList<ToolCategory>(base.toolCategories, TOOL_CATEGORIES);
  const permissionTiers = normalizeCapabilityList<HarnessPermissionTier>(
    base.permissionTiers,
    HARNESS_PERMISSION_TIERS,
  );

  if (config && !config.tools.enabled) {
    toolCalling = false;
    harnessTools = false;
    coreMcpTools = false;
    webTools = false;
    toolCategories = [];
  }

  return {
    structuredOutput,
    streaming: base.streaming === true,
    ...(base.streaming === true && base.reasoningStream === true ? { reasoningStream: true } : {}),
    vision,
    toolCalling,
    harnessTools,
    coreMcpTools,
    ...(coreMcpTools && harnessTools && base.isolatedMcpTools === true
      ? { isolatedMcpTools: true }
      : {}),
    webTools,
    toolCategories,
    permissionTiers,
    usageReporting: base.usageReporting === true,
    costReporting: base.costReporting === true,
    modelDiscovery: base.modelDiscovery === true,
  };
}

function emptyToolPolicy(): ProviderToolPolicy {
  return { enabled: false, disabledTools: [] };
}

export function isToolAllowedByProviderPolicy(
  policy: ProviderToolPolicy,
  toolName: string,
): boolean {
  return policy.enabled && !policy.disabledTools.includes(toolName);
}

/** Narrows a candidate tool list by the provider-level policy without widening it. */
export function narrowProviderToolPolicy(
  policy: ProviderToolPolicy,
  candidates: readonly string[],
): string[] {
  if (!policy.enabled) return [];
  const disabled = new Set(policy.disabledTools);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of candidates) {
    if (result.length >= LLM_TOOL_LIST_MAX_COUNT) break;
    if (disabled.has(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function cloneConfig(config: ProviderConfig): ProviderConfig {
  const clone: ProviderConfig = {
    id: config.id,
    type: config.type,
    label: config.label,
    enabled: config.enabled,
    settings: { ...config.settings },
    tools: { enabled: config.tools.enabled, disabledTools: [...config.tools.disabledTools] },
  };
  if (config.models !== undefined) clone.models = cloneModelCuration(config.models);
  if (config.updatedAt !== undefined) clone.updatedAt = config.updatedAt;
  return clone;
}

/** Fingerprint of provider type and non-secret configured settings (curation excluded). */
export function providerConfigFingerprint(config: ProviderConfig): string {
  const settings = Object.fromEntries(
    Object.entries(config.settings).sort(([a], [b]) => compareStrings(a, b)),
  );
  return createHash('sha256')
    .update(JSON.stringify({ type: config.type, settings }), 'utf8')
    .digest('hex');
}

function cloneCatalogModel(model: CatalogModel): CatalogModel {
  const clone: CatalogModel = {
    id: model.id,
    label: model.label,
    supportsTools: model.supportsTools,
  };
  if (model.contextWindow !== undefined) clone.contextWindow = model.contextWindow;
  if (model.maxOutputTokens !== undefined) clone.maxOutputTokens = model.maxOutputTokens;
  if (model.supportsStructuredOutput !== undefined) {
    clone.supportsStructuredOutput = model.supportsStructuredOutput;
  }
  if (model.supportsVision !== undefined) clone.supportsVision = model.supportsVision;
  if (model.thinkingOptions !== undefined) {
    clone.thinkingOptions = [...model.thinkingOptions];
  }
  if (model.pricing !== undefined) clone.pricing = { ...model.pricing };
  return clone;
}

function cloneCatalog(catalog: ProviderCatalog): ProviderCatalog {
  const clone: ProviderCatalog = {
    models: catalog.models.map(cloneCatalogModel),
  };
  if (catalog.fetchedAt !== undefined) clone.fetchedAt = catalog.fetchedAt;
  if (catalog.stale !== undefined) clone.stale = catalog.stale;
  return clone;
}

export function serializeProviderConfig(config: ProviderConfig): string {
  const parsed = parseProviderConfigValue(config);
  const sortedSettings = Object.fromEntries(
    Object.entries(parsed.settings).sort(([a], [b]) => compareStrings(a, b)),
  );
  const canonical: Record<string, unknown> = {
    id: parsed.id,
    type: parsed.type,
    label: parsed.label,
    enabled: parsed.enabled,
    settings: sortedSettings,
    tools: {
      enabled: parsed.tools.enabled,
      disabledTools: [...parsed.tools.disabledTools].sort(),
    },
  };
  if (parsed.models !== undefined) {
    canonical.models = {
      manual: parsed.models.manual.map(cloneManualModel),
      hidden: [...parsed.models.hidden].sort(),
    };
  }
  if (parsed.updatedAt !== undefined) canonical.updatedAt = parsed.updatedAt;
  return JSON.stringify(canonical);
}

export function parseProviderConfigValue(value: unknown): ProviderConfig {
  const issues = validateProviderConfigShape(value);
  if (issues.length > 0 || !isPlainRecord(value)) {
    throw new ProviderRegistryError(
      'provider_config_invalid',
      issues[0]?.message ?? 'Provider configuration is malformed',
      { issues: boundedIssues(issues) },
    );
  }
  const settings: Record<string, ProviderConfigValue> = {};
  const rawSettings = value.settings;
  if (isPlainRecord(rawSettings)) {
    for (const [key, entry] of Object.entries(rawSettings)) {
      if (isConfigValue(entry)) settings[key] = entry;
    }
  }
  const rawTools = value.tools;
  const tools: ProviderToolPolicy = isPlainRecord(rawTools)
    ? {
        enabled: rawTools.enabled === true,
        disabledTools:
          Array.isArray(rawTools.disabledTools) &&
          rawTools.disabledTools.every((entry): entry is string => typeof entry === 'string')
            ? [...rawTools.disabledTools]
            : [],
      }
    : emptyToolPolicy();
  if (
    typeof value.id !== 'string' ||
    typeof value.type !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.enabled !== 'boolean'
  ) {
    throw new ProviderRegistryError(
      'provider_config_invalid',
      'Provider configuration is malformed',
      { issues: boundedIssues(issues) },
    );
  }
  const config: ProviderConfig = {
    id: value.id,
    type: value.type,
    label: value.label,
    enabled: value.enabled,
    settings,
    tools,
  };
  const models = parseModelCurationValue(value.models);
  if (models !== undefined) config.models = models;
  if (typeof value.updatedAt === 'string') config.updatedAt = value.updatedAt;
  return config;
}

export function deserializeProviderConfig(json: string): ProviderConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new ProviderRegistryError(
      'provider_config_invalid',
      'Provider config is not valid JSON',
      {
        cause: error,
      },
    );
  }
  return parseProviderConfigValue(parsed);
}

function applyModelFlags(raw: Record<string, unknown>, model: CatalogModel): void {
  for (const key of ['supportsStructuredOutput', 'supportsVision'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ProviderRegistryError('provider_protocol_error', `Catalog model ${key} is invalid`);
    }
    model[key] = value;
  }
}

function applyModelLimits(raw: Record<string, unknown>, model: CatalogModel): void {
  for (const key of ['contextWindow', 'maxOutputTokens'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new ProviderRegistryError('provider_protocol_error', `Catalog model ${key} is invalid`);
    }
    model[key] = value;
  }
}

function normalizeThinkingOptions(raw: Record<string, unknown>): string[] | undefined {
  const value = raw.thinkingOptions;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) {
    throw new ProviderRegistryError(
      'provider_protocol_error',
      'Catalog model thinkingOptions are invalid',
    );
  }
  const options: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.trim().length === 0) {
      throw new ProviderRegistryError(
        'provider_protocol_error',
        'Catalog model thinkingOptions are invalid',
      );
    }
    options.push(entry);
  }
  return options;
}

function normalizeModelPricing(raw: Record<string, unknown>): ModelPricing | undefined {
  const value = raw.pricing;
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new ProviderRegistryError('provider_protocol_error', 'Catalog model pricing is invalid');
  }
  const pricing: ModelPricing = {};
  for (const key of ['inputPerMillion', 'outputPerMillion'] as const) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) {
      throw new ProviderRegistryError(
        'provider_protocol_error',
        'Catalog model pricing is invalid',
      );
    }
    pricing[key] = entry;
  }
  return pricing;
}

function normalizeModel(raw: unknown): CatalogModel {
  if (!isPlainRecord(raw)) {
    throw new ProviderRegistryError('provider_protocol_error', 'Catalog model must be an object');
  }
  const { id, label, supportsTools } = raw;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > LLM_MODEL_ID_MAX_LENGTH ||
    typeof label !== 'string' ||
    label.length === 0 ||
    label.length > LLM_LABEL_MAX_LENGTH ||
    typeof supportsTools !== 'boolean'
  ) {
    throw new ProviderRegistryError('provider_protocol_error', 'Catalog model is malformed');
  }
  const model: CatalogModel = { id, label, supportsTools };
  applyModelFlags(raw, model);
  applyModelLimits(raw, model);
  const thinkingOptions = normalizeThinkingOptions(raw);
  if (thinkingOptions !== undefined) model.thinkingOptions = thinkingOptions;
  const pricing = normalizeModelPricing(raw);
  if (pricing !== undefined) model.pricing = pricing;
  return model;
}

function normalizeCatalog(raw: ProviderCatalog): ProviderCatalog {
  if (!isPlainRecord(raw) || !Array.isArray(raw.models)) {
    throw new ProviderRegistryError('provider_protocol_error', 'Provider catalog is malformed');
  }
  const rawModels = raw.models as unknown[];
  const models = rawModels.slice(0, LLM_CATALOG_MAX_MODELS).map((model) => normalizeModel(model));
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) {
      throw new ProviderRegistryError(
        'provider_protocol_error',
        'Catalog contains duplicate models',
      );
    }
    seen.add(model.id);
  }
  const catalog: ProviderCatalog = { models };
  if (raw.stale !== undefined) {
    if (typeof raw.stale !== 'boolean') {
      throw new ProviderRegistryError('provider_protocol_error', 'Catalog stale flag is invalid');
    }
    catalog.stale = raw.stale;
  }
  return catalog;
}

function configuredDefaultModel(config: ProviderConfig): string | undefined {
  const value = config.settings.model;
  return typeof value === 'string' && isNonBlank(value) ? value.trim() : undefined;
}

function manualCatalogModel(
  manual: ProviderManualModel,
  baseCapabilities: ProviderCapabilities,
): CatalogModel {
  const model: CatalogModel = {
    id: manual.id,
    label: manual.label ?? manual.id,
    supportsTools:
      manual.supportsTools ?? (baseCapabilities.toolCalling || baseCapabilities.harnessTools),
  };
  if (manual.contextWindow !== undefined) model.contextWindow = manual.contextWindow;
  if (manual.maxOutputTokens !== undefined) model.maxOutputTokens = manual.maxOutputTokens;
  if (manual.supportsStructuredOutput !== undefined) {
    model.supportsStructuredOutput = manual.supportsStructuredOutput;
  }
  if (manual.supportsVision !== undefined) model.supportsVision = manual.supportsVision;
  if (manual.thinkingOptions !== undefined) model.thinkingOptions = [...manual.thinkingOptions];
  if (manual.pricing !== undefined) model.pricing = { ...manual.pricing };
  return model;
}

/** Deterministic effective catalog: discovered first, then manual, hidden excluded, default kept. */
export function mergeProviderCatalog(
  config: ProviderConfig,
  discovered: ProviderCatalog | undefined,
  baseCapabilities: ProviderCapabilities,
): ProviderCatalog {
  const hidden = new Set(config.models?.hidden ?? []);
  const defaultModel = configuredDefaultModel(config);
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  const pushModel = (model: CatalogModel): void => {
    if (seen.has(model.id)) return;
    if (hidden.has(model.id) && model.id !== defaultModel) return;
    seen.add(model.id);
    models.push(model);
  };
  for (const model of discovered?.models ?? []) pushModel(cloneCatalogModel(model));
  for (const manual of config.models?.manual ?? []) {
    pushModel(manualCatalogModel(manual, baseCapabilities));
  }
  if (defaultModel !== undefined && !seen.has(defaultModel)) {
    pushModel({
      id: defaultModel,
      label: defaultModel,
      supportsTools: baseCapabilities.toolCalling || baseCapabilities.harnessTools,
    });
  }
  let bounded = models;
  if (bounded.length > LLM_CATALOG_MAX_MODELS) {
    const limit = LLM_CATALOG_MAX_MODELS;
    bounded = bounded.slice(0, limit);
    if (defaultModel !== undefined && !bounded.some((model) => model.id === defaultModel)) {
      bounded[limit - 1] = {
        id: defaultModel,
        label: defaultModel,
        supportsTools: baseCapabilities.toolCalling || baseCapabilities.harnessTools,
      };
    }
  }
  const catalog: ProviderCatalog = { models: bounded };
  if (discovered?.fetchedAt !== undefined) catalog.fetchedAt = discovered.fetchedAt;
  if (discovered?.stale !== undefined) catalog.stale = discovered.stale;
  return catalog;
}

function isProviderStatus(value: unknown): value is ProviderStatus {
  return typeof value === 'string' && (PROVIDER_STATUSES as readonly string[]).includes(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && isNonBlank(error.message)) return error.message;
  return 'Provider operation failed';
}

function cloneStatusInfo(status: ProviderStatusInfo): ProviderStatusInfo {
  return {
    state: status.state,
    ...(status.diagnostic !== undefined ? { diagnostic: status.diagnostic } : {}),
  };
}

function cloneCapabilitiesInfo(capabilities: ProviderCapabilities): ProviderCapabilities {
  return {
    ...capabilities,
    toolCategories: [...capabilities.toolCategories],
    permissionTiers: [...capabilities.permissionTiers],
  };
}

const HOST_PATH_PATTERN =
  /(^|[\s"'(=])((?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt)\/|[A-Za-z]:\\)[^\s"'`)]+)/g;

function sanitizeDiagnosticText(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const isControl =
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    result += isControl ? ' ' : character;
  }
  return result.trim();
}

/**
 * Daemon-owned provider type registry and bounded configuration catalog.
 * Registrations and configurations are injected from the composition root; there is no global state.
 */
export class ProviderRegistry {
  private readonly registrations = new Map<string, ProviderTypeRegistration>();
  private readonly configs = new Map<string, ProviderConfig>();
  private readonly adapterCache = new Map<
    string,
    { fingerprint: string; adapter: ProviderAdapter }
  >();
  /** Last discovered catalog before manual/hidden curation. */
  private readonly catalogs = new Map<string, ProviderCatalog>();
  private readonly cache: ProviderSnapshotCachePort | undefined;
  private readonly fingerprints = new Map<string, string>();
  private readonly cachedStatuses = new Map<string, ProviderStatusInfo>();
  private readonly probedCapabilities = new Map<string, ProviderCapabilities>();
  private readonly catalogDiagnostics = new Map<string, string>();
  private readonly maxRegistrations: number;
  private readonly maxConfigs: number;
  private readonly now: () => Date;
  private readonly reportError: ErrorReporter;
  private readonly secretPresence: ProviderSecretPresence;
  private readonly consentsResolver: (config: ProviderConfig) => ProviderConsents;
  private readonly redact: (text: string) => string;

  constructor(options: ProviderRegistryOptions = {}) {
    const maxRegistrations = options.maxRegistrations ?? MAX_PROVIDER_REGISTRATIONS;
    const maxConfigs = options.maxConfigs ?? MAX_PROVIDER_CONFIGS;
    if (!Number.isSafeInteger(maxRegistrations) || maxRegistrations <= 0) {
      throw new RangeError('maxRegistrations must be a positive integer');
    }
    if (!Number.isSafeInteger(maxConfigs) || maxConfigs <= 0) {
      throw new RangeError('maxConfigs must be a positive integer');
    }
    this.maxRegistrations = maxRegistrations;
    this.maxConfigs = maxConfigs;
    this.now = options.now ?? (() => new Date());
    this.reportError = options.reportError ?? (() => undefined);
    this.secretPresence = options.secretPresence ?? (() => false);
    this.consentsResolver = options.consents ?? (() => ({ hostTools: false, network: false }));
    this.redact = options.redact ?? ((text) => text);
    this.cache = options.cache;
  }

  register(registration: ProviderTypeRegistration): void {
    if (typeof registration.type !== 'string' || !PROVIDER_TYPE_PATTERN.test(registration.type)) {
      throw new ProviderRegistryError(
        'invalid_request',
        'Provider type must be lowercase kebab-case',
      );
    }
    if (registration.type.length > LLM_ID_MAX_LENGTH) {
      throw new ProviderRegistryError('invalid_request', 'Provider type is too long');
    }
    if (
      typeof registration.label !== 'string' ||
      registration.label.length === 0 ||
      registration.label.length > LLM_LABEL_MAX_LENGTH
    ) {
      throw new ProviderRegistryError('invalid_request', 'Provider type label is malformed');
    }
    if (typeof registration.createAdapter !== 'function') {
      throw new ProviderRegistryError(
        'invalid_request',
        'Provider type requires an adapter factory',
      );
    }
    if (!Array.isArray(registration.configFields)) {
      throw new ProviderRegistryError('invalid_request', 'configFields must be an array');
    }
    if (registration.configFields.length > LLM_SETTINGS_MAX_KEYS) {
      throw new ProviderRegistryError(
        'invalid_request',
        `A provider type may declare at most ${LLM_SETTINGS_MAX_KEYS} config fields`,
      );
    }
    if (this.registrations.has(registration.type)) {
      throw new ProviderRegistryError(
        'conflict',
        `Provider type ${registration.type} is already registered`,
      );
    }
    if (this.registrations.size >= this.maxRegistrations) {
      throw new ProviderRegistryError('too_large', 'Provider type registration limit reached');
    }
    const fields: ProviderConfigField[] = [...registration.configFields];
    const seenKeys = new Set<string>();
    let secretFields = 0;
    fields.forEach((field, index) => {
      const problem = validateFieldDefinition(field, index);
      if (problem) throw new ProviderRegistryError('invalid_request', problem);
      if (seenKeys.has(field.key)) {
        throw new ProviderRegistryError(
          'invalid_request',
          `Duplicate config field key ${field.key}`,
        );
      }
      seenKeys.add(field.key);
      if (field.kind === 'secret') secretFields += 1;
    });
    if (secretFields > MAX_SECRET_FIELDS) {
      throw new ProviderRegistryError(
        'invalid_request',
        `A provider type may declare at most ${MAX_SECRET_FIELDS} secret fields`,
      );
    }
    this.registrations.set(registration.type, {
      ...registration,
      configFields: fields.map(cloneConfigField),
    });
  }

  hasType(type: string): boolean {
    return this.registrations.has(type);
  }

  getType(type: string): ProviderTypeRegistration | null {
    return this.registrations.get(type) ?? null;
  }

  listTypes(): ProviderTypeRegistration[] {
    return [...this.registrations.values()];
  }

  /** Read-only, secret-free metadata for registered types in registration order. */
  listTypeMetadata(): ProviderTypeMetadata[] {
    return [...this.registrations.values()].map((registration) => ({
      type: registration.type,
      label: registration.label,
      configFields: registration.configFields.map(cloneConfigField),
    }));
  }

  validateConfig(
    config: ProviderConfig,
    options?: ValidateConfigFieldsOptions,
  ): ConfigValidationResult {
    const issues = validateProviderConfigShape(config);
    const registration = this.registrations.get(config.type);
    if (!registration) {
      issues.push(
        issue('type', 'not_registered', `Provider type ${config.type} is not registered`),
      );
      return resultFrom(issues);
    }
    if (issues.length === 0) {
      const fieldResult = validateProviderConfigFields(config, registration.configFields, {
        secretPresence: options?.secretPresence ?? this.secretPresence,
      });
      issues.push(...fieldResult.issues);
    }
    if (issues.length === 0 && registration.validateConfig) {
      const custom = registration.validateConfig(cloneConfig(config));
      if (
        !isPlainRecord(custom) ||
        typeof custom.valid !== 'boolean' ||
        !Array.isArray(custom.issues)
      ) {
        throw new Error(`Provider type ${registration.type} returned an invalid validation result`);
      }
      for (const customIssue of custom.issues) {
        if (
          isPlainRecord(customIssue) &&
          typeof customIssue.field === 'string' &&
          typeof customIssue.code === 'string' &&
          typeof customIssue.message === 'string'
        ) {
          issues.push({
            field: customIssue.field,
            code: customIssue.code as ConfigIssueCode,
            message: customIssue.message,
          });
        }
      }
    }
    return resultFrom(issues);
  }

  upsertConfig(config: ProviderConfig): ProviderConfig {
    const shapeIssues = validateProviderConfigShape(config);
    if (shapeIssues.length > 0) {
      throw new ProviderRegistryError(
        'provider_config_invalid',
        shapeIssues[0]?.message ?? 'Provider configuration is malformed',
        { issues: shapeIssues },
      );
    }
    const next = cloneConfig(config);
    const validation = this.validateConfig(next);
    if (!validation.valid) {
      throw new ProviderRegistryError(
        'provider_config_invalid',
        validation.issues[0]?.message ?? 'Provider configuration is invalid',
        { issues: validation.issues },
      );
    }
    if (!this.configs.has(next.id) && this.configs.size >= this.maxConfigs) {
      throw new ProviderRegistryError('too_large', 'Provider configuration limit reached');
    }
    next.updatedAt = next.updatedAt ?? this.now().toISOString();
    const previous = this.configs.get(next.id);
    const previousSerialized = previous ? serializeProviderConfig(previous) : undefined;
    const nextSerialized = serializeProviderConfig(next);
    const fingerprint = providerConfigFingerprint(next);
    const previousFingerprint = this.fingerprints.get(next.id);
    this.configs.set(next.id, next);
    this.fingerprints.set(next.id, fingerprint);
    if (previousSerialized !== nextSerialized) this.adapterCache.delete(next.id);
    if (
      previous === undefined ||
      previousFingerprint !== fingerprint ||
      previous.type !== next.type
    ) {
      this.clearProviderState(next.id);
      if (previous !== undefined) this.cache?.remove(next.id);
      this.restoreCachedState(next, fingerprint);
    }
    return cloneConfig(next);
  }

  /** Stable endpoint identity for consent checks; never includes secrets or model curation. */
  getFingerprint(configId: string): string | undefined {
    return this.fingerprints.get(configId);
  }

  getConfig(configId: string): ProviderConfig | null {
    const config = this.configs.get(configId);
    return config ? cloneConfig(config) : null;
  }

  listConfigs(): ProviderConfig[] {
    return [...this.configs.values()].map(cloneConfig);
  }

  listConfigsByType(type: string): ProviderConfig[] {
    return [...this.configs.values()].filter((config) => config.type === type).map(cloneConfig);
  }

  removeConfig(configId: string): void {
    if (!this.configs.delete(configId)) {
      throw new ProviderRegistryError(
        'not_found',
        `Provider configuration ${configId} was not found`,
      );
    }
    this.adapterCache.delete(configId);
    this.clearProviderState(configId);
    this.fingerprints.delete(configId);
    this.cache?.remove(configId);
  }

  setConfigEnabled(configId: string, enabled: boolean): ProviderConfig {
    const config = this.requireConfig(configId);
    if (typeof enabled !== 'boolean') {
      throw new ProviderRegistryError('invalid_request', 'enabled must be a boolean');
    }
    const next = cloneConfig(config);
    next.enabled = enabled;
    const validation = this.validateConfig(next);
    if (!validation.valid) {
      throw new ProviderRegistryError(
        'provider_config_invalid',
        validation.issues[0]?.message ?? 'Provider configuration is invalid',
        { issues: validation.issues },
      );
    }
    next.updatedAt = this.now().toISOString();
    this.configs.set(next.id, next);
    return cloneConfig(next);
  }

  setProviderToolPolicy(configId: string, policy: ProviderToolPolicy): ProviderConfig {
    const config = this.requireConfig(configId);
    const issues = validateToolsPolicyShape(policy);
    if (issues.length > 0) {
      throw new ProviderRegistryError(
        'invalid_request',
        issues[0]?.message ?? 'Provider tool policy is invalid',
        { issues },
      );
    }
    const next = cloneConfig(config);
    next.tools = { enabled: policy.enabled, disabledTools: [...policy.disabledTools] };
    next.updatedAt = this.now().toISOString();
    this.configs.set(next.id, next);
    return cloneConfig(next);
  }

  narrowToolsForProvider(configId: string, candidates: readonly string[]): string[] {
    const config = this.requireConfig(configId);
    return narrowProviderToolPolicy(config.tools, candidates);
  }

  getCapabilities(configId: string, catalog?: ProviderCatalog): ProviderCapabilities {
    const config = this.requireConfig(configId);
    const base = this.baseCapabilitiesFor(config);
    const effectiveCatalog = catalog ?? this.effectiveCatalogFor(config);
    return deriveProviderCapabilities(base, config, effectiveCatalog);
  }

  getCatalog(configId: string): ProviderCatalog {
    return this.effectiveCatalogFor(this.requireConfig(configId));
  }

  /** Returns the last known status without probing; used for restored offline projections. */
  getCachedStatus(configId: string): ProviderStatusInfo | undefined {
    this.requireConfig(configId);
    const status = this.cachedStatuses.get(configId);
    return status ? cloneStatusInfo(status) : undefined;
  }

  async getStatus(configId: string): Promise<ProviderStatusInfo> {
    const config = this.requireConfig(configId);
    if (!config.enabled) {
      const status: ProviderStatusInfo = { state: 'disabled' };
      this.cachedStatuses.set(configId, status);
      this.persistCacheEntry(config);
      return status;
    }
    const result = await this.probeStatus(config, true);
    return cloneStatusInfo(result.status);
  }

  /** Flushes queued snapshot cache writes, if a cache is configured. */
  async flushCache(): Promise<void> {
    await this.cache?.flush();
  }

  async refreshCatalog(configId: string): Promise<ProviderCatalog> {
    const config = this.requireConfig(configId);
    if (!config.enabled) {
      const previous = this.catalogs.get(configId);
      if (previous) {
        const stale = cloneCatalog(previous);
        stale.stale = true;
        this.catalogs.set(configId, stale);
      } else {
        this.catalogs.set(configId, { models: [], stale: true });
      }
      return this.getCatalog(configId);
    }
    try {
      const adapter = this.getAdapter(config, this.requireRegistration(config.type));
      const raw = await adapter.listCatalog(cloneConfig(config), { refresh: true });
      const normalized = normalizeCatalog(raw as unknown as ProviderCatalog);
      this.applyDiscoveredCatalog(config, normalized);
      this.persistCacheEntry(config);
      return this.getCatalog(configId);
    } catch (error) {
      this.reportError(error, `provider:${config.id}:catalog`);
      this.recordCatalogFailure(config.id, error);
      const previous = this.catalogs.get(configId);
      if (previous) {
        const stale = cloneCatalog(previous);
        stale.stale = true;
        this.catalogs.set(configId, stale);
      } else {
        this.catalogs.set(configId, { models: [], stale: true });
      }
      this.persistCacheEntry(config);
      return this.getCatalog(configId);
    }
  }

  async getSnapshot(
    configId: string,
    options?: { refreshCatalog?: boolean; probe?: boolean },
  ): Promise<ProviderConfigSnapshot> {
    const config = this.requireConfig(configId);
    let status: ProviderStatusInfo;
    let catalogUpdated = false;
    let probeFailed = false;
    if (options?.probe === false) {
      status = config.enabled
        ? cloneStatusInfo(
            this.cachedStatuses.get(configId) ?? {
              state: 'unreachable',
              diagnostic: 'Provider status has not been checked yet',
            },
          )
        : { state: 'disabled' };
    } else if (config.enabled) {
      const result = await this.probeStatus(config, true);
      status = result.status;
      catalogUpdated = result.catalogUpdated;
      probeFailed = result.probeFailed;
    } else {
      status = { state: 'disabled' };
      this.cachedStatuses.set(configId, status);
      this.persistCacheEntry(config);
    }
    let catalog: ProviderCatalog;
    if (options?.refreshCatalog) {
      if (!config.enabled) catalog = await this.refreshCatalog(configId);
      else if (catalogUpdated) catalog = this.getCatalog(configId);
      else if (probeFailed) catalog = this.getCatalog(configId);
      else catalog = await this.refreshCatalog(configId);
    } else {
      catalog = this.getCatalog(configId);
    }
    const capabilities = this.getCapabilities(configId, catalog);
    const snapshot: ProviderConfigSnapshot = {
      ...cloneConfig(config),
      status: cloneStatusInfo(status),
      capabilities,
      catalog,
      consents: this.consentsResolver(cloneConfig(config)),
      secretPresence: this.secretPresenceFor(config),
    };
    const diagnostic = this.catalogDiagnostics.get(configId) ?? status.diagnostic;
    if (diagnostic !== undefined) snapshot.diagnostic = diagnostic;
    return snapshot;
  }

  serializeConfig(config: ProviderConfig): string {
    return serializeProviderConfig(config);
  }

  private clearProviderState(configId: string): void {
    this.catalogs.delete(configId);
    this.cachedStatuses.delete(configId);
    this.probedCapabilities.delete(configId);
    this.catalogDiagnostics.delete(configId);
  }

  private restoreCachedState(config: ProviderConfig, fingerprint: string): void {
    const cached = this.cache?.get(config.id, fingerprint);
    if (cached === undefined) {
      // Persisted entries whose fingerprint no longer matches are invalidated on upgrade.
      this.cache?.remove(config.id);
      return;
    }
    const restoredCatalog = cloneCatalog(cached.catalog);
    restoredCatalog.stale = true;
    this.catalogs.set(config.id, restoredCatalog);
    const restoredStatus = cloneStatusInfo(cached.status);
    if (restoredStatus.diagnostic !== undefined) {
      restoredStatus.diagnostic = this.diagnostic(
        restoredStatus.diagnostic,
        'Provider reported a diagnostic',
      );
    }
    this.cachedStatuses.set(config.id, restoredStatus);
    this.probedCapabilities.set(config.id, cloneCapabilitiesInfo(cached.capabilities));
    if (cached.catalogDiagnostic !== undefined) {
      this.catalogDiagnostics.set(
        config.id,
        this.diagnostic(cached.catalogDiagnostic, 'Provider catalog refresh failed'),
      );
    }
  }

  private baseCapabilitiesFor(config: ProviderConfig): ProviderCapabilities {
    const probed = this.probedCapabilities.get(config.id);
    if (probed !== undefined) return cloneCapabilitiesInfo(probed);
    try {
      const registration = this.requireRegistration(config.type);
      return this.getAdapter(config, registration).capabilities(cloneConfig(config));
    } catch (error) {
      this.reportError(error, `provider:${config.id}:capabilities`);
      return emptyProviderCapabilities();
    }
  }

  private effectiveCatalogFor(config: ProviderConfig): ProviderCatalog {
    const catalog = mergeProviderCatalog(
      config,
      this.catalogs.get(config.id),
      this.baseCapabilitiesFor(config),
    );
    if (this.catalogDiagnostics.has(config.id)) catalog.stale = true;
    else if (catalog.stale === undefined) catalog.stale = false;
    return catalog;
  }

  private applyDiscoveredCatalog(config: ProviderConfig, normalized: ProviderCatalog): void {
    this.catalogs.set(config.id, {
      models: normalized.models,
      fetchedAt: this.now().toISOString(),
      stale: false,
    });
    this.catalogDiagnostics.delete(config.id);
  }

  private recordCatalogFailure(configId: string, error: unknown): void {
    this.catalogDiagnostics.set(
      configId,
      this.diagnostic(error, 'Provider catalog refresh failed'),
    );
    const previous = this.catalogs.get(configId);
    if (previous) {
      const stale = cloneCatalog(previous);
      stale.stale = true;
      this.catalogs.set(configId, stale);
    }
  }

  private persistCacheEntry(config: ProviderConfig): void {
    if (!this.cache) return;
    const fingerprint = this.fingerprints.get(config.id) ?? providerConfigFingerprint(config);
    const status =
      this.cachedStatuses.get(config.id) ??
      (config.enabled
        ? { state: 'unreachable' as const, diagnostic: 'Provider status has not been checked yet' }
        : { state: 'disabled' as const });
    const discovered = this.catalogs.get(config.id) ?? { models: [] };
    const catalogDiagnostic = this.catalogDiagnostics.get(config.id);
    this.cache.put({
      configId: config.id,
      fingerprint,
      status: cloneStatusInfo(status),
      capabilities: cloneCapabilitiesInfo(this.baseCapabilitiesFor(config)),
      catalog: cloneCatalog(discovered),
      checkedAt: this.now().toISOString(),
      ...(catalogDiagnostic !== undefined ? { catalogDiagnostic } : {}),
    });
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- probe state and catalog preservation mapping
  private async probeStatus(
    config: ProviderConfig,
    updateCatalog: boolean,
  ): Promise<{ status: ProviderStatusInfo; catalogUpdated: boolean; probeFailed: boolean }> {
    let adapter: ProviderAdapter;
    try {
      adapter = this.getAdapter(config, this.requireRegistration(config.type));
    } catch (error) {
      this.reportError(error, `provider:${config.id}:status`);
      const status: ProviderStatusInfo = {
        state: 'unreachable',
        diagnostic: this.diagnostic(error, 'Provider status check failed'),
      };
      this.cachedStatuses.set(config.id, status);
      if (updateCatalog) this.recordCatalogFailure(config.id, status.diagnostic);
      this.persistCacheEntry(config);
      return { status, catalogUpdated: false, probeFailed: true };
    }
    const usedProbe = typeof adapter.probe === 'function';
    let rawStatus: unknown;
    let capabilities: ProviderCapabilities | undefined;
    let catalogRaw: ProviderCatalog | undefined;
    try {
      if (adapter.probe) {
        const result = await adapter.probe(cloneConfig(config));
        rawStatus = result.status;
        capabilities = result.capabilities;
        catalogRaw = result.catalog;
      } else {
        rawStatus = await adapter.status(cloneConfig(config));
      }
    } catch (error) {
      this.reportError(error, `provider:${config.id}:status`);
      const status: ProviderStatusInfo = {
        state: 'unreachable',
        diagnostic: this.diagnostic(error, 'Provider status check failed'),
      };
      this.cachedStatuses.set(config.id, status);
      if (updateCatalog) {
        this.recordCatalogFailure(config.id, status.diagnostic ?? 'Provider status check failed');
      }
      this.persistCacheEntry(config);
      return { status, catalogUpdated: false, probeFailed: usedProbe };
    }
    const status = this.normalizeStatus(rawStatus);
    if (capabilities !== undefined) {
      this.probedCapabilities.set(config.id, cloneCapabilitiesInfo(capabilities));
    }
    let catalogUpdated = false;
    let probeFailed = false;
    if (updateCatalog) {
      if (status.state === 'ready' && catalogRaw !== undefined) {
        try {
          const normalized = normalizeCatalog(catalogRaw);
          this.applyDiscoveredCatalog(config, normalized);
          catalogUpdated = true;
        } catch (error) {
          this.reportError(error, `provider:${config.id}:catalog`);
          this.recordCatalogFailure(config.id, error);
          probeFailed = true;
        }
      } else if (status.state !== 'ready') {
        probeFailed = usedProbe;
        this.recordCatalogFailure(config.id, status.diagnostic ?? 'Provider status check failed');
      }
    }
    this.cachedStatuses.set(config.id, status);
    this.persistCacheEntry(config);
    return { status, catalogUpdated, probeFailed };
  }

  private requireConfig(configId: string): ProviderConfig {
    const config = this.configs.get(configId);
    if (!config) {
      throw new ProviderRegistryError(
        'not_found',
        `Provider configuration ${configId} was not found`,
      );
    }
    return config;
  }

  private requireRegistration(type: string): ProviderTypeRegistration {
    const registration = this.registrations.get(type);
    if (!registration) {
      throw new ProviderRegistryError(
        'provider_config_invalid',
        `Provider type ${type} is not registered`,
      );
    }
    return registration;
  }

  private getAdapter(
    config: ProviderConfig,
    registration: ProviderTypeRegistration,
  ): ProviderAdapter {
    const fingerprint = serializeProviderConfig(config);
    const cached = this.adapterCache.get(config.id);
    if (cached?.fingerprint === fingerprint) return cached.adapter;
    const adapter = registration.createAdapter(cloneConfig(config), {
      now: this.now,
      reportError: this.reportError,
    });
    if (!this.adapterCache.has(config.id) && this.adapterCache.size >= this.maxConfigs) {
      const oldest = this.adapterCache.keys().next().value;
      if (oldest !== undefined) this.adapterCache.delete(oldest);
    }
    this.adapterCache.set(config.id, { fingerprint, adapter });
    return adapter;
  }

  private normalizeStatus(raw: unknown): ProviderStatusInfo {
    if (!isPlainRecord(raw) || !isProviderStatus(raw.state)) {
      this.reportError(
        new ProviderRegistryError('provider_protocol_error', 'Provider returned an invalid status'),
        'provider:status:invalid',
      );
      return { state: 'unreachable', diagnostic: 'Provider returned an invalid status' };
    }
    const status: ProviderStatusInfo = { state: raw.state };
    if (raw.diagnostic !== undefined) {
      const diagnostic =
        typeof raw.diagnostic === 'string' ? raw.diagnostic : String(raw.diagnostic);
      status.diagnostic = this.diagnostic(diagnostic, 'Provider reported a diagnostic');
    }
    return status;
  }

  private diagnostic(value: unknown, fallback: string): string {
    const raw = this.redact(typeof value === 'string' ? value : errorMessage(value));
    const cleaned = sanitizeDiagnosticText(raw).replace(HOST_PATH_PATTERN, '$1[redacted]');
    const bounded = (cleaned.length > 0 ? cleaned : fallback).slice(0, LLM_DIAGNOSTIC_MAX_LENGTH);
    return bounded.length > 0 ? bounded : fallback;
  }

  private secretPresenceFor(config: ProviderConfig): Record<string, boolean> {
    const registration = this.registrations.get(config.type);
    const present: Record<string, boolean> = {};
    if (!registration) return present;
    for (const field of registration.configFields) {
      if (field.kind !== 'secret') continue;
      present[field.key] = this.secretPresence(config.id, field.key);
    }
    return present;
  }
}
