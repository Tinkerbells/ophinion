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
import { Inline, PressRow, SearchField, Stack, StatusBadge, Text, useMessages } from '@ophinion/ui';

import type { LlmSettingsModel } from '../../llm/model';
import { buildModelBrowserGroups } from './model-settings-model';

export interface ModelBrowserProps {
  readonly llm: LlmSettingsModel;
}

export const ModelBrowser = observer(function ModelBrowser({ llm }: ModelBrowserProps) {
  const [query, setQuery] = useState('');
  const t = useMessages();
  const providers = llm.providers.map((view) => ({
    configId: view.configId,
    label: view.label,
    enabled: view.enabled,
    status: view.status,
    stale: view.stale,
    connected: view.connected,
    models: view.models,
  }));
  const groups = buildModelBrowserGroups(providers, query, t);
  let body: ReactNode;
  if (llm.providers.length === 0) {
    body = <Text muted>{t('browseHelp')}</Text>;
  } else if (groups.length === 0) {
    body = <Text muted>{t('noResults')}</Text>;
  } else {
    body = (
      <Stack gap={5}>
        {groups.map((group, index) => {
          return (
            <Stack key={`${group.providerLabel}-${index}`} gap={2}>
              <Stack gap={1}>
                <Inline gap={2}>
                  <Text variant="sectionTitle">{group.providerLabel}</Text>
                  {group.rows[0]?.statusLabel !== t('providerReady') ? (
                    <StatusBadge
                      label={group.rows[0]?.statusLabel ?? ''}
                      tone={group.rows[0]?.tone}
                    />
                  ) : null}
                </Inline>
              </Stack>
              <Stack gap={0}>
                {group.rows.map((row) => (
                  <PressRow
                    key={row.key}
                    label={row.label}
                    description={row.modelId}
                    identifier
                    wrap
                  />
                ))}
              </Stack>
            </Stack>
          );
        })}
      </Stack>
    );
  }

  return (
    <Stack gap={3}>
      <SearchField
        label={t('searchModels')}
        value={query}
        onChangeText={setQuery}
        placeholder={t('searchHelp')}
        clearLabel={t('clearSearch')}
      />
      {body}
    </Stack>
  );
});
