/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/provider-detail.tsx and provider-refresh.tsx
 * (provider/model selection and save validation rebuilt for Ophinion routing).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import {
  Alert,
  Button,
  Inline,
  SelectField,
  Stack,
  Text,
  type FieldInputHandle,
} from '@ophinion/ui';
import type { Route } from '@ophinion/protocol/llm';

import type { LlmSettingsModel } from '../../llm/model';
import { validateDefaultRouteInput, type DefaultRouteErrors } from './model-settings-model';

export interface DefaultRouteFormProps {
  readonly llm: LlmSettingsModel;
}

function focusLater(target: FieldInputHandle | null | undefined): void {
  if (target === null || target === undefined) return;
  setTimeout(() => target.focus(), 0);
}

export const DefaultRouteForm = observer(function DefaultRouteForm({ llm }: DefaultRouteFormProps) {
  const [providerId, setProviderId] = useState(llm.routing?.defaultRoute.configId ?? '');
  const [modelId, setModelId] = useState(llm.routing?.defaultRoute.model ?? '');
  const [errors, setErrors] = useState<DefaultRouteErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const providerRef = useRef<FieldInputHandle | null>(null);
  const modelRef = useRef<FieldInputHandle | null>(null);
  const saving = llm.routingSaving;

  useEffect(() => {
    const route = llm.routing?.defaultRoute;
    setProviderId(route?.configId ?? '');
    setModelId(route?.model ?? '');
    setErrors({});
    setMessage(null);
  }, [llm.routing]);

  const enabledProviders = llm.providers.filter((provider) => provider.enabled);
  const selectedProvider = llm.providerView(providerId);
  const providerOptions = enabledProviders.map((provider) => ({
    label: provider.label,
    value: provider.configId,
  }));
  if (providerId.length > 0 && !providerOptions.some((option) => option.value === providerId)) {
    providerOptions.push({ label: `${providerId} (unavailable)`, value: providerId });
  }
  const modelOptions = [
    { label: 'Provider default', value: '' },
    ...(selectedProvider?.models ?? []).map((model) => ({
      label: model.label.length > 0 ? model.label : model.id,
      value: model.id,
    })),
  ];
  if (modelId.length > 0 && !modelOptions.some((option) => option.value === modelId)) {
    modelOptions.push({ label: `${modelId} (not in catalog)`, value: modelId });
  }
  const canChoose = llm.connected && !saving;
  const canSave = canChoose && enabledProviders.length > 0;
  const currentRoute = llm.routing?.defaultRoute;

  function chooseProvider(value: string): void {
    setProviderId(value);
    const provider = llm.providerView(value);
    setModelId(provider?.models[0]?.id ?? '');
    setErrors({});
    setMessage(null);
    llm.clearRoutingError();
  }

  function chooseModel(value: string): void {
    setModelId(value);
    setErrors((current) =>
      current.model === undefined ? current : { ...current, model: undefined },
    );
    setMessage(null);
    llm.clearRoutingError();
  }

  async function save(): Promise<void> {
    if (!canSave) return;
    setErrors({});
    setMessage(null);
    llm.clearRoutingError();
    const validation = validateDefaultRouteInput(
      providerId.length > 0 ? providerId : null,
      modelId.length > 0 ? modelId : null,
      enabledProviders.map((provider) => ({
        configId: provider.configId,
        enabled: provider.enabled,
        models: provider.models,
      })),
    );
    if (validation.provider !== undefined || validation.model !== undefined) {
      setErrors(validation);
      if (validation.provider !== undefined) focusLater(providerRef.current);
      else focusLater(modelRef.current);
      return;
    }
    const route: Route = {
      configId: providerId,
      ...(modelId.length > 0 ? { model: modelId } : {}),
    };
    const result = await llm.setDefaultRoute(route);
    if (!result.ok) {
      setMessage(result.message);
      const daemonError = llm.providerFieldErrors.defaultRoute;
      if (daemonError !== undefined) {
        setErrors({ provider: daemonError });
        focusLater(providerRef.current);
      }
    }
  }

  return (
    <Stack gap={4}>
      <Stack gap={3}>
        {currentRoute !== undefined ? (
          <Text variant="caption" muted>
            {`Current default: ${llm.providerView(currentRoute.configId)?.label ?? currentRoute.configId} · ${currentRoute.model ?? 'Provider default'}`}
          </Text>
        ) : (
          <Text variant="caption" muted>
            No default route is configured. New chat tasks use the daemon's routing rules.
          </Text>
        )}
        {enabledProviders.length === 0 ? (
          <Text muted>Enable a provider before choosing a default route.</Text>
        ) : null}
        <SelectField
          label="Default provider"
          value={providerId.length > 0 ? providerId : null}
          options={providerOptions}
          onChange={chooseProvider}
          placeholder="Choose a provider"
          error={errors.provider ?? null}
          disabled={!canChoose}
          inputRef={providerRef}
        />
        <SelectField
          label="Default model"
          searchable
          value={modelId}
          options={modelOptions}
          onChange={chooseModel}
          placeholder="Provider default"
          description="Use Provider default to follow the provider’s model choice."
          error={errors.model ?? null}
          disabled={!canChoose || selectedProvider === null}
          inputRef={modelRef}
        />
      </Stack>
      {message !== null || llm.routingError !== null ? (
        <Alert
          title="Default route not saved"
          message={message ?? llm.routingError ?? 'Check the route and try again.'}
        />
      ) : null}
      <Inline gap={2}>
        <Button onPress={() => void save()} busy={saving} disabled={!canSave || saving}>
          Save default route
        </Button>
      </Inline>
    </Stack>
  );
});
