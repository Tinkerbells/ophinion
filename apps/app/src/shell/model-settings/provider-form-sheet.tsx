/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/provider-settings-form.tsx,
 * add-provider-sheet.tsx, instance-form-model.ts, draft-text-row.tsx and instance-settings.ts.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Field,
  Inline,
  SelectField,
  Stack,
  StatusBadge,
  Switch,
  Text,
  type FieldInputHandle,
} from '@ophinion/ui';
import type { ProviderConfigField } from '@ophinion/protocol/llm';

import type { LlmSettingsModel, LlmProviderCatalogView } from '../../llm/model';
import {
  buildProviderFormConfig,
  firstInvalidFieldKey,
  formatFieldDescription,
  initialProviderFormDraft,
  visibleProviderFields,
  type ProviderFormDraft,
} from './model-settings-model';

export interface ProviderFormSheetProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly llm: LlmSettingsModel;
  readonly existing?: LlmProviderCatalogView | null;
  readonly onClose: () => void;
  readonly onSaved: (configId: string) => void;
}

const EMPTY_ERRORS: Readonly<Record<string, string>> = Object.freeze({});

function focusLater(target: FieldInputHandle | null | undefined): void {
  if (target === null || target === undefined) return;
  setTimeout(() => target.focus(), 0);
}

export const ProviderFormSheet = observer(function ProviderFormSheet({
  open,
  mode,
  llm,
  existing = null,
  onClose,
  onSaved,
}: ProviderFormSheetProps) {
  const [draft, setDraft] = useState<ProviderFormDraft>(() => initialProviderFormDraft(null, null));
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>(EMPTY_ERRORS);
  const [formMessage, setFormMessage] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [secretBusy, setSecretBusy] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fieldRefs = useRef<Record<string, FieldInputHandle | null>>({});

  const metadata = llm.providerTypes.find((entry) => entry.type === draft.type) ?? null;
  const typeMetadata =
    mode === 'edit'
      ? (llm.providerTypes.find((entry) => entry.type === (existing?.config.type ?? draft.type)) ??
        null)
      : metadata;

  useEffect(() => {
    if (!open) return;
    const config = mode === 'edit' ? (existing?.config ?? null) : null;
    const initialMetadata =
      mode === 'edit'
        ? (llm.providerTypes.find((entry) => entry.type === config?.type) ?? null)
        : (llm.providerTypes[0] ?? null);
    setDraft(initialProviderFormDraft(config, initialMetadata));
    setFieldErrors(EMPTY_ERRORS);
    setFormMessage(null);
    setSecretError(null);
    setSecretBusy(null);
    setSaving(false);
    fieldRefs.current = {};
    llm.clearProviderFeedback();
    llm.clearSecretError();
    // Reset only when the sheet opens or switches to another configuration.
  }, [open, mode, existing?.configId, llm]);

  const activeMetadata = mode === 'edit' ? typeMetadata : metadata;
  const fields = activeMetadata?.configFields ?? [];
  const visibleFields = visibleProviderFields(fields, draft.settings);
  const secretPresence = existing?.secretPresence ?? {};
  const disabled = saving || llm.providerSaving || !llm.connected;
  const firstField = visibleFields.find((field) => field.kind !== 'toggle');

  function updateSetting(key: string, value: string | boolean): void {
    setDraft((current) => ({
      ...current,
      settings: { ...current.settings, [key]: value },
    }));
    setFieldErrors((current) => {
      const path = `settings.${key}`;
      if (current[path] === undefined) return current;
      const next = { ...current };
      delete next[path];
      return next;
    });
    setFormMessage(null);
  }

  function updateSecret(key: string, value: string): void {
    setDraft((current) => ({
      ...current,
      secrets: { ...current.secrets, [key]: value },
    }));
    setFieldErrors((current) => {
      const path = `settings.${key}`;
      if (current[path] === undefined) return current;
      const next = { ...current };
      delete next[path];
      return next;
    });
    setSecretError(null);
    setFormMessage(null);
  }

  function handleTypeChange(type: string): void {
    const nextMetadata = llm.providerTypes.find((entry) => entry.type === type) ?? null;
    const fresh = initialProviderFormDraft(null, nextMetadata, draft.id);
    setDraft({
      ...fresh,
      id: draft.id,
      label: draft.label,
      enabled: draft.enabled,
      allowProviderTools: draft.allowProviderTools,
    });
    setFieldErrors(EMPTY_ERRORS);
    setFormMessage(null);
    setSecretError(null);
  }

  async function clearSecret(key: string): Promise<void> {
    if (mode !== 'edit' || existing === null) return;
    setSecretBusy(key);
    setSecretError(null);
    const result = await llm.clearProviderSecret(existing.configId, key);
    setSecretBusy(null);
    if (!result.ok) {
      setSecretError(result.message);
      return;
    }
    setDraft((current) => ({ ...current, secrets: { ...current.secrets, [key]: '' } }));
  }

  function focusInvalid(errors: Readonly<Record<string, string>>): void {
    const key = firstInvalidFieldKey(errors, activeMetadata);
    if (key !== null) focusLater(fieldRefs.current[key]);
    else focusLater(fieldRefs.current.label ?? fieldRefs.current.id);
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- validates then stores config and secrets
  async function save(): Promise<void> {
    if (disabled) return;
    setFormMessage(null);
    setSecretError(null);
    const built = buildProviderFormConfig({
      draft,
      metadata: activeMetadata,
      existing: mode === 'edit' ? (existing?.config ?? null) : null,
      secretPresence,
    });
    if (Object.keys(built.fieldErrors).length > 0) {
      setFieldErrors(built.fieldErrors);
      setFormMessage('Check the highlighted fields and try again.');
      focusInvalid(built.fieldErrors);
      return;
    }
    const draftPresence: Record<string, boolean> = { ...secretPresence };
    for (const field of fields) {
      if (field.kind !== 'secret') continue;
      if ((draft.secrets[field.key] ?? '').length > 0) draftPresence[field.key] = true;
    }
    setSaving(true);
    try {
      const saved = await llm.saveProvider(built.config, { secretPresence: draftPresence });
      if (!saved.ok) {
        const errors = saved.fieldErrors;
        setFieldErrors(errors);
        setFormMessage(
          Object.keys(errors).length > 0
            ? 'Check the highlighted fields and try again.'
            : saved.message,
        );
        if (Object.keys(errors).length > 0) focusInvalid(errors);
        return;
      }
      const configId = saved.snapshot.id;
      for (const field of fields) {
        if (field.kind !== 'secret') continue;
        const value = draft.secrets[field.key] ?? '';
        if (value.length === 0) continue;
        const result = await llm.setProviderSecret(configId, field.key, value);
        if (!result.ok) {
          const errors = { [`settings.${field.key}`]: result.message };
          setFieldErrors(errors);
          setSecretError(
            `The provider was saved, but the secret could not be updated. ${result.message}`,
          );
          setFormMessage(null);
          focusInvalid(errors);
          return;
        }
      }
      onSaved(configId);
    } finally {
      setSaving(false);
    }
  }

  function renderSecretAccessory(field: ProviderConfigField): ReactNode {
    if (field.kind !== 'secret') return null;
    const present = mode === 'edit' && existing !== null && secretPresence[field.key] === true;
    return (
      <Inline gap={2}>
        <StatusBadge label={present ? 'Saved' : 'Not set'} tone={present ? 'success' : undefined} />
        {present && mode === 'edit' && existing !== null ? (
          <Button
            size="sm"
            variant="quiet"
            onPress={() => void clearSecret(field.key)}
            busy={secretBusy === field.key}
            disabled={saving || llm.secretSaving || secretBusy !== null}
          >
            Clear
          </Button>
        ) : null}
      </Inline>
    );
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- metadata field kinds render differently
  function renderField(field: ProviderConfigField, index: number): ReactNode {
    const path = `settings.${field.key}`;
    let nextIndex = index + 1;
    while (visibleFields[nextIndex]?.kind === 'toggle') nextIndex++;
    const next = visibleFields[nextIndex];
    const submit = () =>
      next ? focusLater(fieldRefs.current[`settings.${next.key}`]) : void save();
    const description = formatFieldDescription(field);
    const error = fieldErrors[path] ?? null;
    const ref = (node: FieldInputHandle | null) => {
      fieldRefs.current[path] = node;
    };
    if (field.kind === 'secret') {
      return (
        <Field
          key={field.key}
          label={field.label}
          description={description}
          labelAccessory={renderSecretAccessory(field)}
          secureTextEntry
          value={draft.secrets[field.key] ?? ''}
          onChangeText={(value) => updateSecret(field.key, value)}
          error={error}
          placeholder={
            mode === 'edit' && secretPresence[field.key] === true
              ? 'Enter a new value to replace the saved secret'
              : 'Enter secret value'
          }
          inputRef={ref}
          returnKeyType={next ? 'next' : 'done'}
          onSubmitEditing={submit}
          testID={`provider-field-${field.key}`}
        />
      );
    }
    if (field.kind === 'toggle') {
      const checked = draft.settings[field.key] === true;
      return (
        <Stack key={field.key} gap={1}>
          <Switch
            label={field.label}
            description={description}
            checked={checked}
            onCheckedChange={(next) => updateSetting(field.key, next)}
            disabled={saving}
            testID={`provider-field-${field.key}`}
          />
          {error ? (
            <Text variant="caption" muted>
              {error}
            </Text>
          ) : null}
        </Stack>
      );
    }
    if (field.kind === 'select') {
      const rawValue = draft.settings[field.key];
      const value = typeof rawValue === 'string' ? rawValue : '';
      return (
        <SelectField
          key={field.key}
          label={field.label}
          description={description}
          value={value}
          options={field.options}
          onChange={(next) => updateSetting(field.key, next)}
          error={error}
          disabled={saving}
          inputRef={ref}
          testID={`provider-field-${field.key}`}
        />
      );
    }
    if (field.kind === 'number') {
      const rawValue = draft.settings[field.key];
      const value = typeof rawValue === 'string' ? rawValue : '';
      return (
        <Field
          key={field.key}
          label={field.label}
          description={description}
          value={value}
          onChangeText={(next) => updateSetting(field.key, next)}
          placeholder={field.placeholder}
          error={error}
          inputMode="decimal"
          keyboardType="numeric"
          inputRef={ref}
          returnKeyType={next ? 'next' : 'done'}
          onSubmitEditing={submit}
          testID={`provider-field-${field.key}`}
        />
      );
    }
    const rawValue = draft.settings[field.key];
    const value = typeof rawValue === 'string' ? rawValue : '';
    return (
      <Field
        key={field.key}
        label={field.label}
        description={description}
        value={value}
        onChangeText={(next) => updateSetting(field.key, next)}
        placeholder={field.placeholder}
        error={error}
        inputRef={ref}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={next ? 'next' : 'done'}
        onSubmitEditing={submit}
        testID={`provider-field-${field.key}`}
      />
    );
  }

  const title = mode === 'create' ? 'Add provider' : 'Edit provider';
  const typeLabel = activeMetadata?.label ?? draft.type;

  return (
    <AdaptiveModalSheet
      open={open}
      title={title}
      subtitle={mode === 'edit' ? draft.label || draft.id : 'Configure a built-in provider'}
      onClose={onClose}
      dismissible={!saving}
      footer={
        <Inline gap={2}>
          <Button variant="quiet" onPress={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            onPress={() => void save()}
            busy={saving || llm.providerSaving}
            disabled={disabled}
          >
            {mode === 'create' ? 'Create provider' : 'Save provider'}
          </Button>
        </Inline>
      }
    >
      <Stack gap={4}>
        {activeMetadata === null ? (
          <Alert
            title="Provider type unavailable"
            message="Provider type metadata could not be loaded. Close this sheet and retry from Models."
          />
        ) : null}
        {mode === 'edit' ? (
          <Text variant="caption" muted>
            {`Type: ${typeLabel} (${draft.type}) · ID: ${draft.id}`}
          </Text>
        ) : (
          <SelectField
            label="Provider type"
            value={draft.type}
            options={llm.providerTypes.map((entry) => ({
              label: entry.label,
              value: entry.type,
            }))}
            onChange={handleTypeChange}
            disabled={saving || llm.providerTypes.length === 0}
            inputRef={(node) => {
              fieldRefs.current.type = node;
            }}
          />
        )}
        {mode === 'create' ? (
          <Field
            label="Configuration id"
            description="Used in routes and saved configurations."
            value={draft.id}
            onChangeText={(id) => {
              setDraft((current) => ({ ...current, id }));
              setFieldErrors((current) => {
                if (current.id === undefined) return current;
                const next = { ...current };
                delete next.id;
                return next;
              });
            }}
            error={fieldErrors.id ?? null}
            inputRef={(node) => {
              fieldRefs.current.id = node;
            }}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
            onSubmitEditing={() => focusLater(fieldRefs.current.label)}
            testID="provider-id"
          />
        ) : null}
        <Field
          label="Provider name"
          value={draft.label}
          onChangeText={(label) => {
            setDraft((current) => ({ ...current, label }));
            setFieldErrors((current) => {
              if (current.label === undefined) return current;
              const next = { ...current };
              delete next.label;
              return next;
            });
          }}
          error={fieldErrors.label ?? null}
          inputRef={(node) => {
            fieldRefs.current.label = node;
          }}
          returnKeyType={firstField ? 'next' : 'done'}
          onSubmitEditing={() =>
            firstField ? focusLater(fieldRefs.current[`settings.${firstField.key}`]) : void save()
          }
          testID="provider-label"
        />
        <Switch
          label="Enabled"
          description="Disabled providers stay configured but their models are unavailable in chat."
          checked={draft.enabled}
          onCheckedChange={(enabled) => {
            setDraft((current) => ({ ...current, enabled }));
            setFormMessage(null);
          }}
          disabled={saving}
          testID="provider-enabled"
        />
        <Switch
          label="Allow provider tools"
          description="Allow provider-native tools for Tutor. Ordinary chat stays tool-free; Tutor also needs its per-model toggle in Models."
          checked={draft.allowProviderTools}
          onCheckedChange={(allowProviderTools) => {
            setDraft((current) => ({ ...current, allowProviderTools }));
            setFormMessage(null);
          }}
          disabled={saving}
          testID="provider-allow-tools"
        />
        {activeMetadata !== null && visibleFields.length === 0 ? (
          <Text muted>This provider type has no additional settings.</Text>
        ) : null}
        {visibleFields.map(renderField)}
        {secretError ? <Alert title="Secret not updated" message={secretError} /> : null}
        {formMessage ? <Alert title="Provider not saved" message={formMessage} /> : null}
      </Stack>
    </AdaptiveModalSheet>
  );
});
