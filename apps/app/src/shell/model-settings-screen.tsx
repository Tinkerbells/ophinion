/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/provider-list.tsx,
 * provider-detail-page.tsx, provider-detail-sheet.tsx, provider-refresh.tsx,
 * row-summary.ts and provider-notice.tsx (list/detail Models destination rebuilt with
 * Ophinion primitives, daemon provider types and connection states).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useState } from 'react';
import Plus from 'lucide-react-native/icons/plus';
import { metrics } from '@ophinion/ui/tokens';
import { observer } from 'mobx-react-lite';
import {
  Alert,
  Button,
  EmptyState,
  Inline,
  LoadingState,
  Pane,
  PressRow,
  SettingsGroup,
  Stack,
  StatusBadge,
  Text,
  useLayout,
  useTheme,
} from '@ophinion/ui';

import type { LlmSettingsModel } from '../llm/model';
import { useLlmModel } from '../llm/provider';
import { ConnectionSection } from './model-settings/connection-section';
import { DefaultRouteForm } from './model-settings/default-route-form';
import { ModelBrowser } from './model-settings/model-browser';
import { ProviderDetail } from './model-settings/provider-detail';
import { ProviderFormSheet } from './model-settings/provider-form-sheet';
import { providerRowSummary } from './model-settings/model-settings-model';

const ProvidersSection = observer(function ProvidersSection({
  llm,
  providerId,
  onSelect,
  onAdd,
}: {
  readonly llm: LlmSettingsModel;
  readonly providerId: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly onAdd: () => void;
}) {
  const colors = useTheme();
  const addDisabled =
    !llm.connected ||
    llm.providerTypesLoading ||
    !llm.providerTypesLoaded ||
    llm.providerTypes.length === 0;
  const selectedProvider = providerId === null ? null : llm.providerView(providerId);
  const emptyProvidersMessage = llm.connected
    ? 'Add a provider to make models available in chat.'
    : 'No model providers are connected yet.';
  const emptyProviders = llm.catalogEmpty ? (
    <EmptyState title="No providers configured" message={emptyProvidersMessage} />
  ) : (
    <Text variant="label" muted>
      {emptyProvidersMessage}
    </Text>
  );
  return (
    <Stack gap={3}>
      <Inline gap={3}>
        <Text variant="sectionTitle">Providers</Text>
        <Button
          icon={<Plus size={metrics.iconSize.sm} color={colors.foreground} />}
          size="sm"
          variant="outline"
          onPress={onAdd}
          disabled={addDisabled}
        >
          Add provider
        </Button>
      </Inline>
      {llm.providerTypesLoading ? (
        <Text variant="caption" muted>
          Loading provider types.
        </Text>
      ) : null}
      {llm.providerTypesError !== null ? (
        <Stack gap={2}>
          <Alert title="Provider types unavailable" message={llm.providerTypesError} />
          <Inline gap={2}>
            <Button size="sm" variant="outline" onPress={() => void llm.loadProviderTypes(true)}>
              Retry provider types
            </Button>
          </Inline>
        </Stack>
      ) : null}
      {llm.providers.length === 0 ? (
        emptyProviders
      ) : (
        <Stack gap={0}>
          {llm.providers.map((view) => {
            const summary = providerRowSummary({
              enabled: view.enabled,
              status: view.status,
              typeLabel: view.typeLabel,
              configType: view.config.type,
              modelCount: view.models.length,
              stale: view.stale,
              refreshing: view.refreshing,
              connected: view.connected,
            });
            const selected = providerId === view.configId;
            return (
              <PressRow
                key={view.configId}
                label={view.label}
                description={summary.description}
                trailing={<StatusBadge label={summary.statusLabel} tone={summary.tone} />}
                selected={selected}
                onPress={() => onSelect(selected ? null : view.configId)}
                wrap
                testID={`provider-row-${view.configId}`}
              />
            );
          })}
        </Stack>
      )}
      {selectedProvider !== null ? (
        <Stack gap={3}>
          <Inline gap={2}>
            <Button variant="quiet" size="sm" onPress={() => onSelect(null)}>
              Back to models
            </Button>
          </Inline>
          <ProviderDetail
            key={selectedProvider.configId}
            llm={llm}
            view={selectedProvider}
            onRemoved={() => onSelect(null)}
          />
        </Stack>
      ) : null}
      {providerId !== null && selectedProvider === null ? (
        <Stack gap={3}>
          <Text variant="sectionTitle">Provider unavailable</Text>
          <Text muted>This provider configuration is no longer present on the daemon.</Text>
          <Inline gap={2}>
            <Button variant="outline" onPress={() => onSelect(null)}>
              Clear selection
            </Button>
          </Inline>
        </Stack>
      ) : null}
    </Stack>
  );
});

export const ModelSettingsScreen = observer(function ModelSettingsScreen() {
  const llm = useLlmModel();
  const { compact } = useLayout();
  const [providerId, setProviderId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    if (llm.connected) void llm.openCatalog();
  }, [llm, llm.connected, llm.connectionStatus, llm.daemonId]);

  useEffect(() => {
    setProviderId(null);
    setCreateOpen(false);
  }, [llm.daemonId]);

  const models = (
    <Stack gap={3}>
      <Inline gap={2}>
        <Text variant="sectionTitle">All models</Text>
      </Inline>
      <ModelBrowser llm={llm} />
    </Stack>
  );

  return (
    <Stack gap={0} fill>
      <Pane scroll padding={compact ? 4 : 6}>
        <Stack gap={6}>
          <SettingsGroup>
            <ConnectionSection model={llm} />
          </SettingsGroup>
          {llm.catalogError !== null ? (
            <Stack gap={2}>
              <Alert title="Provider catalog unavailable" message={llm.catalogError} />
              <Inline gap={2}>
                <Button
                  size="sm"
                  variant="outline"
                  onPress={() => void llm.openCatalog()}
                  disabled={!llm.connected}
                >
                  Retry
                </Button>
              </Inline>
            </Stack>
          ) : null}
          {llm.catalogLoading ? (
            <LoadingState label="Loading providers" />
          ) : (
            <>
              <SettingsGroup>
                <ProvidersSection
                  llm={llm}
                  providerId={providerId}
                  onSelect={setProviderId}
                  onAdd={() => setCreateOpen(true)}
                />
              </SettingsGroup>
              {llm.providers.length > 0 ? (
                <SettingsGroup>
                  <Text variant="sectionTitle">Default route</Text>
                  <DefaultRouteForm llm={llm} />
                </SettingsGroup>
              ) : null}
              {llm.providers.length > 0 && providerId === null ? models : null}
            </>
          )}
        </Stack>
      </Pane>
      <ProviderFormSheet
        open={createOpen}
        mode="create"
        llm={llm}
        onClose={() => setCreateOpen(false)}
        onSaved={(configId) => {
          setCreateOpen(false);
          setProviderId(configId);
        }}
      />
    </Stack>
  );
});
