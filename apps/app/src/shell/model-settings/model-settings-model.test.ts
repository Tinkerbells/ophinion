/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/detail-sections.test.ts and
 * provider-selection/model-catalog.test.ts (status/freshness/form helper cases).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, test } from 'vitest';
import type {
  ProviderConfig,
  ProviderConfigField,
  ProviderTypeMetadata,
} from '@ophinion/protocol/llm';
import {
  addManualModel,
  buildModelBrowserGroups,
  buildProviderFormConfig,
  curationOf,
  filterProviderModels,
  firstInvalidFieldKey,
  formatCheckedAt,
  formatFieldDescription,
  formatModelCount,
  hideModelId,
  initialProviderFormDraft,
  providerFreshnessPresentation,
  providerRowSummary,
  providerStatusPresentation,
  removeManualModel,
  showModelId,
  validateDefaultRouteInput,
  validateManualModelInput,
  visibleProviderFields,
} from './model-settings-model';

const OMP_METADATA: ProviderTypeMetadata = {
  type: 'omp',
  label: 'Oh My Pi',
  configFields: [
    { kind: 'command', key: 'command', label: 'Executable', required: true, defaultValue: 'omp' },
    { kind: 'text', key: 'model', label: 'Default model', required: true },
    {
      kind: 'select',
      key: 'mode',
      label: 'Run mode',
      options: [
        { value: 'headless', label: 'Headless' },
        { value: 'rpc', label: 'RPC' },
      ],
      defaultValue: 'rpc',
    },
    {
      kind: 'number',
      key: 'timeoutMs',
      label: 'Timeout',
      min: 1000,
      max: 60000,
      step: 500,
      defaultValue: 30000,
    },
    { kind: 'toggle', key: 'hostConsent', label: 'Allow host tier', defaultValue: false },
    { kind: 'secret', key: 'apiKey', label: 'API key' },
    {
      kind: 'text',
      key: 'proxy',
      label: 'Proxy',
      visibleWhen: { field: 'mode', equals: 'rpc' },
    },
  ],
};

const BASE_CONFIG: ProviderConfig = {
  id: 'omp-1',
  type: 'omp',
  label: 'OMP local',
  enabled: true,
  settings: { command: 'omp', model: 'model-a', mode: 'rpc', timeoutMs: 30000, hostConsent: false },
  tools: { enabled: false, disabledTools: ['shell'] },
  models: { manual: [{ id: 'manual-1' }], hidden: ['hidden-1'] },
};

describe('provider status and freshness presentation', () => {
  test('maps every provider status to a text label, tone and safe message', () => {
    expect(providerStatusPresentation('ready')).toMatchObject({ label: 'Ready', tone: 'success' });
    expect(providerStatusPresentation('unauthenticated')).toMatchObject({
      label: 'Not authenticated',
      tone: 'warning',
    });
    expect(providerStatusPresentation('not_installed')).toMatchObject({
      label: 'Not installed',
      tone: 'warning',
    });
    expect(providerStatusPresentation('unreachable')).toMatchObject({
      label: 'Unreachable',
      tone: 'danger',
    });
    expect(providerStatusPresentation('disabled')).toMatchObject({ label: 'Disabled' });
    expect(providerStatusPresentation('disabled').tone).toBeUndefined();
  });

  test('does not fabricate check times and keeps stale rows visible while refreshing', () => {
    expect(formatCheckedAt(null)).toBe('Not checked yet');
    expect(formatCheckedAt('not-a-date')).toBe('Not checked yet');
    const now = Date.parse('2026-12-25T00:10:00.000Z');
    expect(formatCheckedAt('2026-12-25T00:09:40.000Z', now)).toBe('Checked just now');
    expect(formatCheckedAt('2026-12-25T00:05:00.000Z', now)).toBe('Checked 5 min ago');
    const stale = providerFreshnessPresentation(
      {
        connected: true,
        stale: true,
        freshnessReason: 'stale-flag',
        checkedAt: '2026-12-25T00:00:00.000Z',
        unchecked: false,
        refreshing: true,
        testing: false,
      },
      now,
    );
    expect(stale.badges.map((badge) => badge.label)).toEqual(['Refreshing', 'Stale']);
    expect(stale.checkedLabel).toBe('Checked 10 min ago');
    expect(stale.detail).toContain('Existing rows stay visible');
    const disconnected = providerFreshnessPresentation(
      {
        connected: false,
        stale: true,
        freshnessReason: 'unchecked',
        checkedAt: null,
        unchecked: true,
        refreshing: false,
        testing: false,
      },
      now,
    );
    expect(disconnected.badges.map((badge) => badge.label)).toEqual([
      'Stale',
      'Not checked',
      'Disconnected',
    ]);
    expect(disconnected.checkedLabel).toBe('Not checked yet');
    expect(disconnected.detail).toContain('Disconnected');
  });

  test('summarizes provider rows with status, model count and stale marker', () => {
    expect(
      providerRowSummary({
        enabled: true,
        status: 'ready',
        typeLabel: 'Oh My Pi',
        configType: 'omp',
        modelCount: 2,
        stale: true,
        refreshing: false,
        connected: false,
      }),
    ).toEqual({
      description: 'Oh My Pi · 2 models · Stale',
      statusLabel: 'Disconnected',
      tone: 'danger',
    });
    expect(
      providerRowSummary({
        enabled: true,
        status: 'ready',
        typeLabel: 'Oh My Pi',
        configType: 'omp',
        modelCount: 1,
        stale: true,
        refreshing: false,
        connected: true,
      }),
    ).toMatchObject({ statusLabel: 'Stale', tone: 'warning' });
    expect(
      providerRowSummary({
        enabled: false,
        status: 'disabled',
        typeLabel: null,
        configType: 'future',
        modelCount: 0,
        stale: false,
        refreshing: false,
        connected: true,
      }),
    ).toMatchObject({ description: 'future · 0 models', statusLabel: 'Disabled' });
  });
});

describe('model browser grouping and search', () => {
  const providers = [
    {
      configId: 'omp-1',
      label: 'Local OMP',
      enabled: true,
      status: 'ready' as const,
      stale: false,
      connected: true,
      models: [
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ],
    },
    {
      configId: 'api-1',
      label: 'Remote API',
      enabled: true,
      status: 'ready' as const,
      stale: true,
      connected: false,
      models: [{ id: 'model-a', label: 'Remote Model A' }],
    },
    {
      configId: 'off-1',
      label: 'Disabled provider',
      enabled: false,
      status: 'disabled' as const,
      stale: false,
      connected: true,
      models: [{ id: 'off-model', label: 'Off model' }],
    },
  ];

  test('groups models by provider and searches id, label and provider label', () => {
    const all = buildModelBrowserGroups(providers, '');
    expect(all.map((group) => group.providerLabel)).toEqual([
      'Local OMP',
      'Remote API',
      'Disabled provider',
    ]);
    expect(all[0]?.rows.map((row) => [row.modelId, row.statusLabel])).toEqual([
      ['model-a', 'Ready'],
      ['model-b', 'Ready'],
    ]);
    expect(all[1]?.rows[0]).toMatchObject({ statusLabel: 'Stale', tone: 'warning' });
    expect(all[2]?.rows[0]).toMatchObject({ statusLabel: 'Disabled' });
    const remote = buildModelBrowserGroups(providers, 'remote model-a');
    expect(remote).toHaveLength(1);
    expect(remote[0]?.rows).toHaveLength(1);
    expect(remote[0]?.rows[0]?.reason).toContain('Connect to the daemon');
    expect(buildModelBrowserGroups(providers, 'missing')).toEqual([]);
  });

  test('filters provider models by label and id', () => {
    expect(formatModelCount(1)).toBe('1 model');
    expect(formatModelCount(3)).toBe('3 models');
    const models = [
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ];
    expect(filterProviderModels(models, 'model-b').map((model) => model.id)).toEqual(['model-b']);
    expect(filterProviderModels(models, 'nothing')).toEqual([]);
  });
});

describe('metadata-driven provider form', () => {
  test('initializes defaults, keeps existing settings and never loads secret values', () => {
    const fresh = initialProviderFormDraft(null, OMP_METADATA, 'omp-new');
    expect(fresh).toMatchObject({
      id: 'omp-new',
      type: 'omp',
      label: '',
      enabled: true,
      settings: {
        command: 'omp',
        model: '',
        mode: 'rpc',
        timeoutMs: '30000',
        hostConsent: false,
        proxy: '',
      },
      secrets: { apiKey: '' },
    });
    const edited = initialProviderFormDraft(BASE_CONFIG, OMP_METADATA);
    expect(edited.settings).toMatchObject({ command: 'omp', model: 'model-a', timeoutMs: '30000' });
    expect(edited.secrets).toEqual({ apiKey: '' });
  });

  test('applies visibleWhen and describes number bounds and step', () => {
    const fields = visibleProviderFields(OMP_METADATA.configFields, {
      command: 'omp',
      model: 'model-a',
      mode: 'rpc',
      timeoutMs: '30000',
      hostConsent: false,
      proxy: '',
    });
    expect(fields.map((field) => field.key)).toContain('proxy');
    const hidden = visibleProviderFields(OMP_METADATA.configFields, {
      command: 'omp',
      model: 'model-a',
      mode: 'headless',
      timeoutMs: '30000',
      hostConsent: false,
      proxy: '',
    });
    expect(hidden.map((field) => field.key)).not.toContain('proxy');
    const timeout = OMP_METADATA.configFields.find(
      (field) => field.key === 'timeoutMs',
    ) as ProviderConfigField;
    expect(formatFieldDescription(timeout)).toBe('Range 1000 to 60000. Step 500.');
  });

  test('builds a valid omp config, parses numbers and preserves existing curation/tools', () => {
    const draft = {
      ...initialProviderFormDraft(BASE_CONFIG, OMP_METADATA),
      settings: {
        command: 'omp',
        model: 'model-a',
        mode: 'rpc',
        timeoutMs: '45000',
        hostConsent: true,
        proxy: '',
      },
    };
    const built = buildProviderFormConfig({
      draft,
      metadata: OMP_METADATA,
      existing: BASE_CONFIG,
      secretPresence: {},
    });
    expect(built.fieldErrors).toEqual({});
    expect(built.config).toMatchObject({
      id: 'omp-1',
      type: 'omp',
      label: 'OMP local',
      enabled: true,
      settings: {
        command: 'omp',
        model: 'model-a',
        mode: 'rpc',
        timeoutMs: 45000,
        hostConsent: true,
      },
      tools: { enabled: false, disabledTools: ['shell'] },
      models: { manual: [{ id: 'manual-1' }], hidden: ['hidden-1'] },
    });
    expect(built.config.settings).not.toHaveProperty('proxy');
  });

  test('enables provider tools explicitly while preserving disabled tools', () => {
    const draft = {
      ...initialProviderFormDraft(BASE_CONFIG, OMP_METADATA),
      allowProviderTools: true,
    };
    const built = buildProviderFormConfig({
      draft,
      metadata: OMP_METADATA,
      existing: BASE_CONFIG,
      secretPresence: {},
    });
    expect(built.fieldErrors).toEqual({});
    expect(built.config.tools).toEqual({ enabled: true, disabledTools: ['shell'] });
    const fresh = buildProviderFormConfig({
      draft: { ...initialProviderFormDraft(null, OMP_METADATA, 'omp-new'), label: 'New' },
      metadata: OMP_METADATA,
      existing: null,
      secretPresence: {},
    });
    expect(fresh.config.tools).toEqual({ enabled: false, disabledTools: [] });
  });

  test('reports field-specific errors for required, number and select values', () => {
    const draft = {
      ...initialProviderFormDraft(null, OMP_METADATA, 'omp-2'),
      label: '',
      settings: {
        command: ' ',
        model: '',
        mode: 'bad',
        timeoutMs: 'abc',
        hostConsent: false,
        proxy: '',
      },
    };
    const built = buildProviderFormConfig({
      draft,
      metadata: OMP_METADATA,
      existing: null,
      secretPresence: {},
    });
    expect(built.fieldErrors.label).toBeDefined();
    expect(built.fieldErrors['settings.command']).toBeDefined();
    expect(built.fieldErrors['settings.model']).toBeDefined();
    expect(built.fieldErrors['settings.mode']).toBeDefined();
    expect(built.fieldErrors['settings.timeoutMs']).toBeDefined();
    expect(firstInvalidFieldKey(built.fieldErrors, OMP_METADATA)).toBe('label');
  });

  test('treats a typed secret as present for validation but keeps it out of settings', () => {
    const metadata: ProviderTypeMetadata = {
      type: 'api',
      label: 'API',
      configFields: [
        { kind: 'text', key: 'baseUrl', label: 'Base URL', required: true },
        { kind: 'secret', key: 'apiKey', label: 'API key', required: true },
      ],
    };
    const draft = {
      ...initialProviderFormDraft(null, metadata, 'api-1'),
      label: 'API provider',
      settings: { baseUrl: 'https://example.test/v1' },
      secrets: { apiKey: 'secret-value' },
    };
    const built = buildProviderFormConfig({
      draft,
      metadata,
      existing: null,
      secretPresence: {},
    });
    expect(built.fieldErrors).toEqual({});
    expect(built.config.settings).toEqual({ baseUrl: 'https://example.test/v1' });
    expect(JSON.stringify(built.config)).not.toContain('secret-value');
  });

  test('rejects unknown provider metadata and malformed number ranges', () => {
    const draft = initialProviderFormDraft(BASE_CONFIG, OMP_METADATA);
    const unknown = buildProviderFormConfig({
      draft: { ...draft, id: 'x', label: 'X' },
      metadata: null,
      existing: null,
      secretPresence: {},
    });
    expect(unknown.fieldErrors.type).toBeDefined();
    const badRange = buildProviderFormConfig({
      draft: {
        ...draft,
        settings: { ...draft.settings, command: 'omp', model: 'm', timeoutMs: '999999' },
      },
      metadata: OMP_METADATA,
      existing: null,
      secretPresence: {},
    });
    expect(badRange.fieldErrors['settings.timeoutMs']).toBeDefined();
  });
});

describe('routing and model curation helpers', () => {
  test('validates the default route against enabled providers and their catalogs', () => {
    const providers = [
      { configId: 'a', enabled: true, models: [{ id: 'm1' }] },
      { configId: 'b', enabled: false, models: [{ id: 'm2' }] },
    ];
    expect(validateDefaultRouteInput(null, null, providers)).toEqual({
      provider: 'Choose an enabled provider.',
    });
    expect(validateDefaultRouteInput('b', 'm2', providers)).toEqual({
      provider: 'Choose an enabled provider.',
    });
    expect(validateDefaultRouteInput('a', 'm2', providers)).toEqual({
      model: 'Choose a model from this provider.',
    });
    expect(validateDefaultRouteInput('a', 'm1', providers)).toEqual({});
    expect(validateDefaultRouteInput('a', null, providers)).toEqual({});
  });

  test('validates manual model entries and preserves existing input on refusal', () => {
    expect(validateManualModelInput({ id: ' ', label: '' }, ['model-a']).errors.id).toBeDefined();
    expect(validateManualModelInput({ id: 'model-a', label: '' }, ['model-a']).errors.id).toBe(
      'This model id already exists.',
    );
    expect(
      validateManualModelInput({ id: 'model-b', label: 'Model B' }, ['model-a']),
    ).toMatchObject({ id: 'model-b', label: 'Model B', errors: {} });
    expect(
      validateManualModelInput({ id: 'model-b', label: ' ' }, ['model-a']).label,
    ).toBeUndefined();
  });

  test('adds, removes, hides and restores without mutating the previous curation', () => {
    const initial = curationOf(BASE_CONFIG);
    const added = addManualModel(initial, { id: 'manual-2', label: 'Manual 2' });
    expect(added.manual.map((model) => model.id)).toEqual(['manual-1', 'manual-2']);
    expect(addManualModel(added, { id: 'manual-2' })).toBe(added);
    const removed = removeManualModel(added, 'manual-1');
    expect(removed.manual.map((model) => model.id)).toEqual(['manual-2']);
    const hidden = hideModelId(removed, 'model-a');
    expect(hidden.hidden).toEqual(['hidden-1', 'model-a']);
    expect(hideModelId(hidden, 'model-a')).toBe(hidden);
    const shown = showModelId(hidden, 'model-a');
    expect(shown.hidden).toEqual(['hidden-1']);
    expect(initial.manual.map((model) => model.id)).toEqual(['manual-1']);
  });
});
