/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-selection/model-catalog.ts and provider-selection.ts
 * (provider-grouped searchable model list presentation).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useState, type ReactNode } from 'react';
import { observer } from 'mobx-react-lite';
import { PressRow, SearchField, Stack, StatusBadge, Text } from '@ophinion/ui';

import type { LlmSettingsModel } from '../../llm/model';
import { buildModelBrowserGroups } from './model-settings-model';

export interface ModelBrowserProps {
  readonly llm: LlmSettingsModel;
}

export const ModelBrowser = observer(function ModelBrowser({ llm }: ModelBrowserProps) {
  const [query, setQuery] = useState('');
  const providers = llm.providers.map((view) => ({
    configId: view.configId,
    label: view.label,
    enabled: view.enabled,
    status: view.status,
    stale: view.stale,
    connected: view.connected,
    models: view.models,
  }));
  const groups = buildModelBrowserGroups(providers, query);
  let body: ReactNode;
  if (llm.providers.length === 0) {
    body = <Text muted>Add a provider to see its models here.</Text>;
  } else if (groups.length === 0) {
    body = <Text muted>No models match this search.</Text>;
  } else {
    body = (
      <Stack gap={4}>
        {groups.map((group, index) => (
          <Stack key={`${group.providerLabel}-${index}`} gap={1}>
            <Text variant="label" muted>
              {group.providerLabel}
            </Text>
            <Stack gap={0}>
              {group.rows.map((row) => {
                const description =
                  row.reason !== null ? `${row.modelId} · ${row.reason}` : row.modelId;
                return (
                  <PressRow
                    key={row.key}
                    label={row.label}
                    description={description}
                    wrap
                    trailing={<StatusBadge label={row.statusLabel} tone={row.tone} />}
                  />
                );
              })}
            </Stack>
          </Stack>
        ))}
      </Stack>
    );
  }

  return (
    <Stack gap={3}>
      <SearchField
        label="Search models"
        value={query}
        onChangeText={setQuery}
        placeholder="Search by model, id or provider"
        clearLabel="Clear model search"
      />
      {body}
    </Stack>
  );
});
