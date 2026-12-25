// New file (not derived from Paseo): app-local validation and safe text helpers for LLM settings.

import {
  LLM_HIDDEN_MODELS_MAX_COUNT,
  LLM_ID_MAX_LENGTH,
  LLM_LABEL_MAX_LENGTH,
  LLM_MANUAL_MODELS_MAX_COUNT,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_SETTINGS_MAX_KEYS,
  LLM_SETTINGS_STRING_MAX_LENGTH,
  type ProviderConfig,
  type ProviderConfigField,
  type ProviderConfigSnapshot,
  type ProviderConfigValue,
  type ProviderTypeMetadata,
} from '@ophinion/protocol/llm';

const MAX_TOKEN_LENGTH = 4096;
const MAX_DIAGNOSTIC_LENGTH = 240;
const PROVIDER_TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;
const SECRET_SETTING_WORDS: Readonly<Record<string, true>> = {
  secret: true,
  token: true,
  password: true,
  passwd: true,
  credential: true,
  authorization: true,
};

/** Matches common secret field names without treating counters like `maxTokens` as secrets. */
export function isSecretSettingKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((token) => SECRET_SETTING_WORDS[token] === true)) return true;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index] === 'api' && tokens[index + 1] === 'key') return true;
  }
  return false;
}
const HOST_PATH_PATTERN =
  /(^|[\s"'(=])((?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt)\/|[A-Za-z]:\\)[^\s"'`)]+)/g;
const CREDENTIAL_PATTERN =
  /\b(token|api[_-]?key|password|passwd|secret|authorization)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi;
const BEARER_PATTERN = /\bBearer\s+\S+/gi;

export interface ValidatedLlmConnection {
  readonly endpoint: string;
  readonly token: string;
}

export type LlmConnectionValidation =
  | { readonly ok: true; readonly value: ValidatedLlmConnection }
  | { readonly ok: false; readonly message: string };

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  );
}

/** Accepts a loopback ws:// endpoint or a secure wss:// endpoint, never embedded secrets or queries. */
export function validateLlmConnection(endpoint: string, token: string): LlmConnectionValidation {
  const trimmedEndpoint = endpoint.trim();
  if (trimmedEndpoint.length === 0) {
    return {
      ok: false,
      message: 'Enter a daemon WebSocket endpoint such as ws://127.0.0.1:4317.',
    };
  }
  let url: URL;
  try {
    url = new URL(trimmedEndpoint);
  } catch {
    return {
      ok: false,
      message: 'Enter a valid WebSocket endpoint such as ws://127.0.0.1:4317.',
    };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, message: 'Use a loopback ws:// endpoint or a secure wss:// endpoint.' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return {
      ok: false,
      message: 'Remove credentials from the endpoint. Enter the access token separately.',
    };
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, message: 'Remove query parameters and fragments from the endpoint.' };
  }
  if (url.hostname.length === 0) {
    return { ok: false, message: 'Enter an endpoint with a host.' };
  }
  if (url.protocol === 'ws:' && !isLoopbackHostname(url.hostname)) {
    return { ok: false, message: 'Use a loopback ws:// endpoint or a secure wss:// endpoint.' };
  }
  const trimmedToken = token.trim();
  if (trimmedToken.length === 0) {
    return { ok: false, message: 'Enter the daemon access token.' };
  }
  if (trimmedToken.length > MAX_TOKEN_LENGTH) {
    return { ok: false, message: 'The access token is too long.' };
  }
  if (hasControlCharacters(trimmedToken)) {
    return { ok: false, message: 'The access token contains invalid characters.' };
  }
  return { ok: true, value: { endpoint: url.toString(), token: trimmedToken } };
}

/** Bounded safe diagnostic: strips host paths, credential-looking text and the session token. */
export function sanitizeLlmDiagnostic(
  value: unknown,
  token = '',
  maxLength = MAX_DIAGNOSTIC_LENGTH,
): string | null {
  if (typeof value !== 'string') return null;
  let text = value.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return null;
  if (token.length > 0) text = text.split(token).join('[redacted]');
  text = text
    .replace(HOST_PATH_PATTERN, '$1[redacted]')
    .replace(CREDENTIAL_PATTERN, '$1=[redacted]')
    .replace(BEARER_PATTERN, 'Bearer [redacted]');
  if (text.length === 0) return null;
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

export interface ProviderValidationIssue {
  readonly field: string;
  readonly message: string;
}

export interface ProviderValidationResult {
  readonly ok: boolean;
  readonly fieldErrors: Readonly<Record<string, string>>;
  readonly issues: readonly ProviderValidationIssue[];
}

export interface ProviderValidationContext {
  readonly types: readonly ProviderTypeMetadata[];
  readonly typesLoaded: boolean;
  readonly secretPresence: Readonly<Record<string, boolean>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function fieldActive(
  field: ProviderConfigField,
  settings: Record<string, ProviderConfigValue>,
  fields: readonly ProviderConfigField[],
): boolean {
  if (field.visibleWhen === undefined) return true;
  return effectiveValue(settings, fields, field.visibleWhen.field) === field.visibleWhen.equals;
}

function isNonBlank(value: string): boolean {
  return value.trim().length > 0;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- one branch per declarative field kind
function validateFieldValue(
  field: ProviderConfigField,
  value: ProviderConfigValue,
  push: (field: string, message: string) => void,
): void {
  const path = `settings.${field.key}`;
  switch (field.kind) {
    case 'text':
      if (typeof value !== 'string') push(path, 'Enter text.');
      else if (value.length > LLM_SETTINGS_STRING_MAX_LENGTH) push(path, 'Value is too long.');
      return;
    case 'command':
      if (typeof value !== 'string') push(path, 'Enter a command.');
      else if (
        !isNonBlank(value) ||
        value.length > LLM_SETTINGS_STRING_MAX_LENGTH ||
        hasControlCharacters(value)
      ) {
        push(path, 'Enter a valid command.');
      }
      return;
    case 'select':
      if (typeof value !== 'string' || !field.options.some((option) => option.value === value)) {
        push(path, 'Choose one of the allowed options.');
      }
      return;
    case 'toggle':
      if (typeof value !== 'boolean') push(path, 'Choose on or off.');
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        push(path, 'Enter a number.');
      } else if (
        (field.min !== undefined && value < field.min) ||
        (field.max !== undefined && value > field.max)
      ) {
        push(path, 'Enter a number within the allowed range.');
      }
      return;
    case 'secret':
      push(path, 'Secrets are stored separately.');
      return;
  }
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- required, secret and per-field checks
function validateSettings(
  config: ProviderConfig,
  fields: readonly ProviderConfigField[] | null,
  context: ProviderValidationContext,
  push: (field: string, message: string) => void,
): void {
  if (!isRecord(config.settings)) {
    push('settings', 'Settings must be an object.');
    return;
  }
  const settings = config.settings;
  const entries = Object.entries(settings);
  if (entries.length > LLM_SETTINGS_MAX_KEYS) {
    push('settings', `Use at most ${LLM_SETTINGS_MAX_KEYS} settings.`);
    return;
  }
  const byKey = new Map((fields ?? []).map((field) => [field.key, field]));
  for (const [key, value] of entries) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      push(`settings.${key}`, 'Setting value is malformed.');
      continue;
    }
    const field = byKey.get(key);
    if (fields !== null) {
      if (!field) {
        push(`settings.${key}`, 'This setting is not supported.');
        continue;
      }
    }
    if (field) validateFieldValue(field, value as ProviderConfigValue, push);
  }
  if (fields === null) return;
  for (const field of fields) {
    if (!fieldActive(field, settings, fields)) continue;
    const required = field.required === true;
    if (field.kind === 'secret') {
      const present = context.secretPresence[field.key] === true;
      if (required && config.enabled && !present) {
        push(`settings.${field.key}`, 'This secret is required.');
      }
      continue;
    }
    if (!Object.hasOwn(settings, field.key)) {
      if (required) push(`settings.${field.key}`, 'This field is required.');
      continue;
    }
    const value = settings[field.key];
    if (
      required &&
      (field.kind === 'text' || field.kind === 'command') &&
      typeof value === 'string' &&
      !isNonBlank(value)
    ) {
      push(`settings.${field.key}`, 'This field is required.');
    }
  }
}

function validateModels(
  config: ProviderConfig,
  push: (field: string, message: string) => void,
): void {
  const models = config.models;
  if (models === undefined) return;
  if (!isRecord(models)) {
    push('models', 'Model curation is malformed.');
    return;
  }
  const manual = Array.isArray(models.manual) ? models.manual : null;
  const hidden = Array.isArray(models.hidden) ? models.hidden : null;
  if (manual === null || hidden === null) {
    push('models', 'Model curation is malformed.');
    return;
  }
  if (manual.length > LLM_MANUAL_MODELS_MAX_COUNT) {
    push('models.manual', `Use at most ${LLM_MANUAL_MODELS_MAX_COUNT} manual models.`);
  }
  if (hidden.length > LLM_HIDDEN_MODELS_MAX_COUNT) {
    push('models.hidden', `Hide at most ${LLM_HIDDEN_MODELS_MAX_COUNT} models.`);
  }
  const seenManual = new Set<string>();
  manual.forEach((entry, index) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !isNonBlank(entry.id)) {
      push(`models.manual.${index}.id`, 'Enter a model id.');
      return;
    }
    if (entry.id.length > LLM_MODEL_ID_MAX_LENGTH) {
      push(`models.manual.${index}.id`, 'Model id is too long.');
    }
    if (seenManual.has(entry.id)) push(`models.manual.${index}.id`, 'Model id must be unique.');
    seenManual.add(entry.id);
  });
  const seenHidden = new Set<string>();
  hidden.forEach((entry, index) => {
    if (typeof entry !== 'string' || !isNonBlank(entry)) {
      push(`models.hidden.${index}`, 'Hidden model id is malformed.');
      return;
    }
    if (entry.length > LLM_MODEL_ID_MAX_LENGTH) {
      push(`models.hidden.${index}`, 'Hidden model id is too long.');
    }
    if (seenHidden.has(entry)) push(`models.hidden.${index}`, 'Hidden model id must be unique.');
    seenHidden.add(entry);
    const defaultModel = config.settings.model;
    if (typeof defaultModel === 'string' && entry === defaultModel) {
      push(`models.hidden.${index}`, 'The default model cannot be hidden.');
    }
  });
}

/** Validates a provider configuration before it reaches the daemon. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- identity, metadata and curation checks
export function validateProviderConfig(
  config: ProviderConfig,
  context: ProviderValidationContext,
): ProviderValidationResult {
  const issues: ProviderValidationIssue[] = [];
  const seenFields = new Set<string>();
  const push = (field: string, message: string): void => {
    if (seenFields.has(field)) return;
    seenFields.add(field);
    issues.push({ field, message });
  };
  if (!isRecord(config)) {
    push('config', 'Provider configuration is malformed.');
  } else {
    if (
      typeof config.id !== 'string' ||
      config.id.length === 0 ||
      config.id.length > LLM_ID_MAX_LENGTH ||
      !isNonBlank(config.id)
    ) {
      push('id', `Enter a provider id up to ${LLM_ID_MAX_LENGTH} characters.`);
    }
    if (
      typeof config.type !== 'string' ||
      config.type.length === 0 ||
      config.type.length > LLM_ID_MAX_LENGTH ||
      !PROVIDER_TYPE_PATTERN.test(config.type)
    ) {
      push('type', 'Provider type must be lowercase kebab-case.');
    }
    if (
      typeof config.label !== 'string' ||
      config.label.length === 0 ||
      config.label.length > LLM_LABEL_MAX_LENGTH ||
      !isNonBlank(config.label)
    ) {
      push('label', `Enter a provider name up to ${LLM_LABEL_MAX_LENGTH} characters.`);
    }
    if (typeof config.enabled !== 'boolean') push('enabled', 'Enabled must be on or off.');
    if (!isRecord(config.tools)) {
      push('tools', 'Tool policy is malformed.');
    } else {
      if (typeof config.tools.enabled !== 'boolean')
        push('tools.enabled', 'Tool policy is malformed.');
      if (
        !Array.isArray(config.tools.disabledTools) ||
        !config.tools.disabledTools.every((name) => typeof name === 'string')
      ) {
        push('tools.disabledTools', 'Disabled tools are malformed.');
      }
    }
    const metadata = context.types.find((entry) => entry.type === config.type);
    if (context.typesLoaded && !metadata) {
      push('type', 'Unknown provider type. It cannot be edited.');
    }
    validateSettings(config, metadata?.configFields ?? null, context, push);
    validateModels(config, push);
  }
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) fieldErrors[issue.field] = issue.message;
  return { ok: issues.length === 0, fieldErrors, issues };
}

/** Extracts the editable configuration fields from an authoritative provider snapshot. */
export function providerConfigFromSnapshot(snapshot: ProviderConfigSnapshot): ProviderConfig {
  const settings: ProviderConfig['settings'] = {};
  for (const [key, value] of Object.entries(snapshot.settings)) {
    if (Object.hasOwn(snapshot.secretPresence, key)) continue;
    if (isSecretSettingKey(key)) continue;
    settings[key] = value;
  }
  return {
    id: snapshot.id,
    type: snapshot.type,
    label: snapshot.label,
    enabled: snapshot.enabled,
    settings,
    tools: {
      enabled: snapshot.tools.enabled,
      disabledTools: [...snapshot.tools.disabledTools],
    },
    ...(snapshot.models !== undefined
      ? {
          models: {
            manual: snapshot.models.manual.map((model) => ({ ...model })),
            hidden: [...snapshot.models.hidden],
          },
        }
      : {}),
    ...(snapshot.updatedAt !== undefined ? { updatedAt: snapshot.updatedAt } : {}),
  };
}
