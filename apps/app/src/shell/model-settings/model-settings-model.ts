/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/instance-form-model.ts,
 * provider-settings-form.tsx, row-summary.ts and detail-sections.ts;
 * provider-selection/model-catalog.ts
 * (provider status, freshness, model list grouping and metadata-driven form helpers
 * rebuilt for Ophinion's provider types, manual models and hidden ids).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  LLM_LABEL_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  type ProviderConfig,
  type ProviderConfigField,
  type ProviderConfigValue,
  type ProviderManualModel,
  type ProviderModelCuration,
  type ProviderStatus,
  type ProviderTypeMetadata,
} from '@ophinion/protocol/llm';
import { englishTranslate, type Translate } from '@ophinion/ui/messages';
import { validateProviderConfig } from '../../llm/validation';

export type BadgeTone = 'success' | 'warning' | 'danger';

export interface ProviderStatusPresentation {
  readonly label: string;
  readonly tone: BadgeTone | undefined;
  readonly message: string;
}

export function providerStatusPresentation(
  status: ProviderStatus,
  t: Translate = englishTranslate,
): ProviderStatusPresentation {
  switch (status) {
    case 'ready':
      return { label: t('providerReady'), tone: 'success', message: t('providerReadyMessage') };
    case 'unauthenticated':
      return {
        label: t('providerNotAuthenticated'),
        tone: 'warning',
        message: t('providerAuthMessage'),
      };
    case 'not_installed':
      return {
        label: t('providerNotInstalled'),
        tone: 'warning',
        message: t('providerNotInstalledMessage'),
      };
    case 'unreachable':
      return {
        label: t('providerUnreachable'),
        tone: 'danger',
        message: t('providerUnreachableMessage'),
      };
    case 'disabled':
      return {
        label: t('providerDisabled'),
        tone: undefined,
        message: t('providerDisabledMessage'),
      };
  }
}

export function filterProviderModels<T extends { readonly id: string; readonly label: string }>(
  models: readonly T[],
  query: string,
): readonly T[] {
  const normalized = normalizedQuery(query);
  if (normalized.length === 0) return models;
  const tokens = normalized.split(' ');
  return models.filter((model) => {
    const haystack = `${model.label} ${model.id}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function formatModelCount(count: number, t: Translate = englishTranslate): string {
  return t('modelCount', { count });
}

/** Formats a bounded last-checked label without inventing a timestamp when none exists. */
export function formatCheckedAt(
  checkedAt: string | null,
  now = Date.now(),
  t: Translate = englishTranslate,
): string {
  if (checkedAt === null || checkedAt.length === 0) return t('checkedNotChecked');
  const parsed = Date.parse(checkedAt);
  if (!Number.isFinite(parsed)) return t('checkedNotChecked');
  const diff = Math.max(0, now - parsed);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return t('checkedJustNow');
  if (diff < hour) return t('checkedMinAgo', { count: Math.floor(diff / minute) });
  if (diff < day) return t('checkedHoursAgo', { count: Math.floor(diff / hour) });
  if (diff < 7 * day) return t('checkedDaysAgo', { count: Math.floor(diff / day) });
  return t('checkedAtDate', { date: new Date(parsed).toISOString().slice(0, 10) });
}

export interface ProviderFreshnessInput {
  readonly connected: boolean;
  readonly stale: boolean;
  readonly freshnessReason: 'fresh' | 'stale-flag' | 'unchecked' | 'expired';
  readonly checkedAt: string | null;
  readonly unchecked: boolean;
  readonly refreshing: boolean;
  readonly testing: boolean;
}

export interface ProviderFreshnessPresentation {
  readonly badges: readonly { readonly label: string; readonly tone: BadgeTone | undefined }[];
  readonly checkedLabel: string;
  readonly detail: string;
}

export function providerFreshnessPresentation(
  view: ProviderFreshnessInput,
  now = Date.now(),
  t: Translate = englishTranslate,
): ProviderFreshnessPresentation {
  const badges: Array<{ label: string; tone: BadgeTone | undefined }> = [];
  if (view.refreshing) badges.push({ label: t('refreshing'), tone: 'warning' });
  if (view.testing) badges.push({ label: t('testing'), tone: 'warning' });
  if (view.stale) badges.push({ label: t('stale'), tone: 'warning' });
  if (view.unchecked) badges.push({ label: t('notChecked'), tone: undefined });
  if (!view.connected) badges.push({ label: t('disconnected'), tone: 'danger' });
  let detail: string;
  if (!view.connected) {
    detail = t('freshnessDisconnected');
  } else if (view.refreshing || view.testing) {
    detail = t('freshnessChecking');
  } else {
    switch (view.freshnessReason) {
      case 'fresh':
        detail = t('freshnessFresh');
        break;
      case 'stale-flag':
        detail = t('freshnessStale');
        break;
      case 'expired':
        detail = t('freshnessExpired');
        break;
      case 'unchecked':
        detail = t('freshnessUnchecked');
        break;
    }
  }
  return {
    badges,
    checkedLabel: formatCheckedAt(view.checkedAt, now, t),
    detail,
  };
}

export interface ProviderRowSummary {
  readonly description: string;
  readonly statusLabel: string;
  readonly tone: BadgeTone | undefined;
}

export interface ProviderRowSummaryInput {
  readonly enabled: boolean;
  readonly status: ProviderStatus;
  readonly typeLabel: string | null;
  readonly configType: string;
  readonly modelCount: number;
  readonly stale: boolean;
  readonly refreshing: boolean;
  readonly connected: boolean;
}

export function providerRowSummary(
  view: ProviderRowSummaryInput,
  t: Translate = englishTranslate,
): ProviderRowSummary {
  const status = providerStatusPresentation(view.enabled ? view.status : 'disabled', t);
  const parts = [view.typeLabel ?? view.configType, formatModelCount(view.modelCount, t)];
  let statusLabel = status.label;
  let tone = status.tone;
  const staleLabel = t('stale');
  const disconnectedLabel = t('disconnected');
  if (view.enabled && !view.connected) {
    statusLabel = disconnectedLabel;
    tone = 'danger';
  } else if (view.enabled && view.stale && view.status === 'ready') {
    statusLabel = staleLabel;
    tone = 'warning';
  }
  if (view.stale && statusLabel !== staleLabel) parts.push(staleLabel);
  if (view.refreshing) parts.push(t('refreshing'));
  if (!view.connected && statusLabel !== disconnectedLabel) parts.push(disconnectedLabel);
  return { description: parts.join(' · '), statusLabel, tone };
}

export interface ModelBrowserRow {
  readonly key: string;
  readonly label: string;
  readonly modelId: string;
  readonly statusLabel: string;
  readonly tone: BadgeTone | undefined;
  readonly reason: string | null;
}

export interface ModelBrowserGroup {
  readonly providerLabel: string;
  readonly rows: readonly ModelBrowserRow[];
}

export interface ModelBrowserProviderInput {
  readonly configId: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly status: ProviderStatus;
  readonly stale: boolean;
  readonly connected: boolean;
  readonly models: readonly { readonly id: string; readonly label: string }[];
}

function normalizedQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

function rowMatchesQuery(
  provider: ModelBrowserProviderInput,
  model: { readonly id: string; readonly label: string },
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const haystack = `${model.label} ${model.id} ${provider.label}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function browserRowStatus(
  provider: ModelBrowserProviderInput,
  t: Translate = englishTranslate,
): {
  label: string;
  tone: BadgeTone | undefined;
  reason: string | null;
} {
  if (!provider.enabled || provider.status === 'disabled') {
    return { label: t('providerDisabled'), tone: undefined, reason: t('modelDisabledReason') };
  }
  if (provider.status !== 'ready') {
    const presentation = providerStatusPresentation(provider.status, t);
    return {
      label: presentation.label,
      tone: presentation.tone,
      reason: presentation.message,
    };
  }
  if (provider.stale) {
    return {
      label: t('stale'),
      tone: 'warning',
      reason: provider.connected ? t('refreshProviderReason') : t('connectDaemonModel'),
    };
  }
  return { label: t('providerReady'), tone: 'success', reason: null };
}

/** Provider-grouped searchable model list for the Models destination. */
export function buildModelBrowserGroups(
  providers: readonly ModelBrowserProviderInput[],
  query: string,
  t: Translate = englishTranslate,
): readonly ModelBrowserGroup[] {
  const tokens = normalizedQuery(query).split(' ').filter(Boolean);
  const groups: Array<{ providerLabel: string; rows: ModelBrowserRow[] }> = [];
  for (const provider of providers) {
    const status = browserRowStatus(provider, t);
    const rows: ModelBrowserRow[] = [];
    for (const model of provider.models) {
      if (!rowMatchesQuery(provider, model, tokens)) continue;
      rows.push({
        key: `${provider.configId}:${model.id}`,
        label: model.label.length > 0 ? model.label : model.id,
        modelId: model.id,
        statusLabel: status.label,
        tone: status.tone,
        reason: status.reason,
      });
    }
    if (rows.length > 0) groups.push({ providerLabel: provider.label, rows });
  }
  return groups;
}

export type DraftSettingValue = string | boolean;

export interface ProviderFormDraft {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly allowProviderTools: boolean;
  readonly settings: Readonly<Record<string, DraftSettingValue>>;
  readonly secrets: Readonly<Record<string, string>>;
}

function defaultDraftValue(field: ProviderConfigField): DraftSettingValue | undefined {
  switch (field.kind) {
    case 'secret':
      return undefined;
    case 'text':
    case 'command':
      return field.defaultValue ?? '';
    case 'select':
      return field.defaultValue ?? field.options[0]?.value ?? '';
    case 'toggle':
      return field.defaultValue ?? false;
    case 'number':
      return field.defaultValue === undefined ? '' : String(field.defaultValue);
  }
}

function draftValueFromConfig(
  field: ProviderConfigField,
  value: ProviderConfigValue,
): DraftSettingValue {
  if (field.kind === 'toggle') return value === true;
  if (field.kind === 'number')
    return typeof value === 'number' ? String(value) : String(value ?? '');
  return typeof value === 'string' ? value : String(value);
}

/** Builds the editable draft from a saved config or from type defaults for a new provider. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- metadata defaults plus existing config
export function initialProviderFormDraft(
  config: ProviderConfig | null,
  metadata: ProviderTypeMetadata | null,
  suggestedId = '',
): ProviderFormDraft {
  const settings: Record<string, DraftSettingValue> = {};
  const secrets: Record<string, string> = {};
  const fields = metadata?.configFields ?? [];
  for (const field of fields) {
    if (field.kind === 'secret') {
      secrets[field.key] = '';
      continue;
    }
    const existing =
      config && Object.hasOwn(config.settings, field.key) ? config.settings[field.key] : undefined;
    const value =
      existing !== undefined ? draftValueFromConfig(field, existing) : defaultDraftValue(field);
    if (value !== undefined) settings[field.key] = value;
  }
  if (metadata === null && config !== null) {
    for (const [key, value] of Object.entries(config.settings)) {
      settings[key] = typeof value === 'boolean' ? value : String(value);
    }
  }
  return {
    id: config?.id ?? suggestedId,
    type: metadata?.type ?? config?.type ?? '',
    label: config?.label ?? '',
    enabled: config?.enabled ?? true,
    allowProviderTools: config?.tools.enabled ?? false,
    settings,
    secrets,
  };
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- resolves draft values per field kind
function effectiveDraftValue(
  key: string,
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, DraftSettingValue>>,
): ProviderConfigValue | undefined {
  const field = fields.find((entry) => entry.key === key);
  let raw: DraftSettingValue | undefined;
  if (Object.hasOwn(settings, key)) raw = settings[key];
  else if (field !== undefined && field.kind !== 'secret') raw = defaultDraftValue(field);
  if (field?.kind === 'number') {
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }
  if (field?.kind === 'toggle') {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  }
  return raw;
}

function fieldActive(
  field: ProviderConfigField,
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, DraftSettingValue>>,
): boolean {
  if (field.visibleWhen === undefined) return true;
  return (
    effectiveDraftValue(field.visibleWhen.field, fields, settings) === field.visibleWhen.equals
  );
}

export function visibleProviderFields(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, DraftSettingValue>>,
): readonly ProviderConfigField[] {
  return fields.filter((field) => fieldActive(field, fields, settings));
}

/** Human-readable description including number bounds and step from metadata. */
export function formatFieldDescription(
  field: ProviderConfigField,
  t: Translate = englishTranslate,
): string | undefined {
  const parts: string[] = [];
  if (field.description) parts.push(field.description);
  if (field.kind === 'number') {
    if (field.min !== undefined && field.max !== undefined) {
      parts.push(t('fieldRange', { min: field.min, max: field.max }));
    } else if (field.min !== undefined) {
      parts.push(t('fieldMinimum', { min: field.min }));
    } else if (field.max !== undefined) {
      parts.push(t('fieldMaximum', { max: field.max }));
    }
    if (field.step !== undefined) parts.push(t('fieldStep', { step: field.step }));
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}

export interface ProviderConfigBuildInput {
  readonly draft: ProviderFormDraft;
  readonly metadata: ProviderTypeMetadata | null;
  readonly existing: ProviderConfig | null;
  readonly secretPresence: Readonly<Record<string, boolean>>;
}

export interface ProviderConfigBuildResult {
  readonly config: ProviderConfig;
  readonly fieldErrors: Readonly<Record<string, string>>;
}

interface FieldValueResult {
  readonly value?: ProviderConfigValue;
  readonly omit?: boolean;
  readonly error?: string;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- validates every metadata field kind
function parseFieldValue(
  field: Exclude<ProviderConfigField, { kind: 'secret' }>,
  raw: DraftSettingValue | undefined,
  t: Translate,
): FieldValueResult {
  if (field.kind === 'toggle') return { value: raw === true };
  if (field.kind === 'select') {
    const value = typeof raw === 'string' ? raw : '';
    if (!field.options.some((option) => option.value === value)) {
      return { error: t('errorChooseOption') };
    }
    return { value };
  }
  if (field.kind === 'number') {
    let text = '';
    if (typeof raw === 'string') text = raw.trim();
    else if (raw !== undefined) text = String(raw);
    if (text.length === 0) {
      return field.required === true ? { error: t('errorRequired') } : { omit: true };
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return { error: t('errorNumber') };
    if (
      (field.min !== undefined && parsed < field.min) ||
      (field.max !== undefined && parsed > field.max)
    ) {
      return { error: t('errorNumberRange') };
    }
    return { value: parsed };
  }
  const text = typeof raw === 'string' ? raw : '';
  if (field.required === true && text.trim().length === 0) {
    return { error: t('errorRequired') };
  }
  if (text.length === 0) return { omit: true };
  return { value: text };
}

/** Converts a form draft into a provider config and field-specific validation errors. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- validates metadata fields and curation
export function buildProviderFormConfig(
  input: ProviderConfigBuildInput,
  t: Translate = englishTranslate,
): ProviderConfigBuildResult {
  const { draft, metadata, existing, secretPresence } = input;
  const fields = metadata?.configFields ?? [];
  const visible = visibleProviderFields(fields, draft.settings);
  const visibleKeys = new Set(visible.map((field) => field.key));
  const secretKeys = new Set(
    fields.filter((field) => field.kind === 'secret').map((field) => field.key),
  );
  const errors: Record<string, string> = {};
  const settings: Record<string, ProviderConfigValue> = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing.settings)) {
      if (secretKeys.has(key) || visibleKeys.has(key)) continue;
      settings[key] = value;
    }
  }
  for (const field of visible) {
    if (field.kind === 'secret') continue;
    const result = parseFieldValue(field, draft.settings[field.key], t);
    if (result.error !== undefined) {
      errors[`settings.${field.key}`] = result.error;
      continue;
    }
    if (result.value !== undefined) settings[field.key] = result.value;
  }
  const id = draft.id.trim();
  const label = draft.label.trim();
  const type = metadata?.type ?? draft.type;
  if (metadata === null) errors.type = t('errorUnknownProviderType');
  if (id.length === 0) errors.id = t('errorProviderId');
  if (label.length === 0) errors.label = t('errorProviderName');
  const config: ProviderConfig = {
    id,
    type,
    label,
    enabled: draft.enabled,
    settings,
    tools: {
      enabled: draft.allowProviderTools,
      disabledTools: existing ? [...existing.tools.disabledTools] : [],
    },
    ...(existing?.models !== undefined
      ? {
          models: {
            manual: existing.models.manual.map((model) => ({ ...model })),
            hidden: [...existing.models.hidden],
          },
        }
      : {}),
    ...(existing?.updatedAt !== undefined ? { updatedAt: existing.updatedAt } : {}),
  };
  const mergedPresence: Record<string, boolean> = { ...secretPresence };
  for (const field of fields) {
    if (field.kind !== 'secret') continue;
    const draftSecret = draft.secrets[field.key] ?? '';
    if (draftSecret.length > 0) mergedPresence[field.key] = true;
  }
  const validation = validateProviderConfig(config, {
    types: metadata !== null ? [metadata] : [],
    typesLoaded: metadata !== null,
    secretPresence: mergedPresence,
  });
  for (const [field, message] of Object.entries(validation.fieldErrors)) {
    if (errors[field] === undefined) errors[field] = message;
  }
  return { config, fieldErrors: errors };
}

/** Ordered first invalid field key for focus restoration in the provider form. */
export function firstInvalidFieldKey(
  fieldErrors: Readonly<Record<string, string>>,
  metadata: ProviderTypeMetadata | null,
): string | null {
  const order = [
    'id',
    'type',
    'label',
    ...(metadata?.configFields.map((field) => `settings.${field.key}`) ?? []),
  ];
  for (const key of order) {
    if (fieldErrors[key] !== undefined) return key;
  }
  for (const key of Object.keys(fieldErrors)) return key;
  return null;
}

export interface RouteProviderInput {
  readonly configId: string;
  readonly enabled: boolean;
  readonly models: readonly { readonly id: string }[];
}

export interface DefaultRouteErrors {
  readonly provider?: string;
  readonly model?: string;
}

export function validateDefaultRouteInput(
  configId: string | null,
  model: string | null,
  providers: readonly RouteProviderInput[],
  t: Translate = englishTranslate,
): DefaultRouteErrors {
  const providerId = configId?.trim() ?? '';
  if (providerId.length === 0) return { provider: t('errorChooseProvider') };
  const provider = providers.find((entry) => entry.configId === providerId);
  if (provider === undefined || !provider.enabled) {
    return { provider: t('errorChooseProvider') };
  }
  const modelId = model?.trim() ?? '';
  if (modelId.length > 0 && !provider.models.some((entry) => entry.id === modelId)) {
    return { model: t('errorChooseModelFromProvider') };
  }
  return {};
}

export interface ManualModelValidationInput {
  readonly id: string;
  readonly label: string;
}

export interface ManualModelValidationResult {
  readonly id: string;
  readonly label?: string;
  readonly errors: { readonly id?: string; readonly label?: string };
}

export function validateManualModelInput(
  input: ManualModelValidationInput,
  existingIds: readonly string[],
  t: Translate = englishTranslate,
): ManualModelValidationResult {
  const id = input.id.trim();
  const label = input.label.trim();
  const errors: { id?: string; label?: string } = {};
  if (id.length === 0) errors.id = t('errorModelId');
  else if (id.length > LLM_MODEL_ID_MAX_LENGTH) errors.id = t('errorModelIdTooLong');
  else if (existingIds.includes(id)) errors.id = t('errorModelIdExists');
  if (label.length > LLM_LABEL_MAX_LENGTH) errors.label = t('errorModelLabelTooLong');
  return {
    id,
    ...(label.length > 0 ? { label } : {}),
    errors,
  };
}

export function curationOf(config: ProviderConfig | null): ProviderModelCuration {
  return {
    manual: (config?.models?.manual ?? []).map((entry) => ({ ...entry })),
    hidden: [...(config?.models?.hidden ?? [])],
  };
}

export function addManualModel(
  curation: ProviderModelCuration,
  entry: ProviderManualModel,
): ProviderModelCuration {
  if (curation.manual.some((model) => model.id === entry.id)) return curation;
  return { manual: [...curation.manual, { ...entry }], hidden: [...curation.hidden] };
}

export function removeManualModel(
  curation: ProviderModelCuration,
  id: string,
): ProviderModelCuration {
  return {
    manual: curation.manual.filter((model) => model.id !== id).map((model) => ({ ...model })),
    hidden: [...curation.hidden],
  };
}

export function hideModelId(curation: ProviderModelCuration, id: string): ProviderModelCuration {
  if (curation.hidden.includes(id)) return curation;
  return {
    manual: curation.manual.map((model) => ({ ...model })),
    hidden: [...curation.hidden, id],
  };
}

export function showModelId(curation: ProviderModelCuration, id: string): ProviderModelCuration {
  return {
    manual: curation.manual.map((model) => ({ ...model })),
    hidden: curation.hidden.filter((entry) => entry !== id),
  };
}

export function isDefaultProviderModel(config: ProviderConfig, id: string): boolean {
  return typeof config.settings.model === 'string' && config.settings.model === id;
}
