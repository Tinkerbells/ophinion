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
import { observer } from 'mobx-react-lite';
import {
  Alert,
  Button,
  EmptyState,
  Inline,
  ListDetail,
  LoadingState,
  Pane,
  PressRow,
  Section,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
} from '@ophinion/ui';

import { useLlmModel } from '../llm/provider';
import { useShellModel } from './context';
import { ConnectionSection } from './model-settings/connection-section';
import { DefaultRouteForm } from './model-settings/default-route-form';
import { ModelBrowser } from './model-settings/model-browser';
import { ProviderDetail } from './model-settings/provider-detail';
import { ProviderFormSheet } from './model-settings/provider-form-sheet';
import { formatModelCount, providerRowSummary } from './model-settings/model-settings-model';

type ModelsSelection =
  | { readonly kind: 'provider'; readonly configId: string }
  | { readonly kind: 'route' }
  | { readonly kind: 'models' };

// eslint-disable-next-line sonarjs/cognitive-complexity -- one Models destination with list/detail states
export const ModelSettingsScreen = observer(function ModelSettingsScreen() {
  const shell = useShellModel();
  const llm = useLlmModel();
  const [selection, setSelection] = useState<ModelsSelection | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    if (llm.connected) void llm.openCatalog();
  }, [llm, llm.connected, llm.connectionStatus, llm.daemonId]);

  useEffect(() => {
    setSelection(null);
    setCreateOpen(false);
  }, [llm.daemonId]);

  const addDisabled =
    !llm.connected ||
    llm.providerTypesLoading ||
    !llm.providerTypesLoaded ||
    llm.providerTypes.length === 0;
  const currentRoute = llm.routing?.defaultRoute;
  const routeDescription =
    currentRoute === undefined
      ? 'Not configured'
      : `${llm.providerView(currentRoute.configId)?.label ?? currentRoute.configId} · ${currentRoute.model ?? 'Provider default'}`;
  const selectedProvider =
    selection?.kind === 'provider' ? llm.providerView(selection.configId) : null;

  const list = (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text variant="title">Providers</Text>
        <Inline gap={2}>
          <Button variant="outline" onPress={() => setCreateOpen(true)} disabled={addDisabled}>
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
      </Stack>

      {llm.providers.length === 0 ? (
        <Text muted>
          {llm.connected
            ? 'No providers are configured yet. Add one to make models available in chat.'
            : 'No model providers are connected yet. Connect to your daemon to list and manage providers.'}
        </Text>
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
            return (
              <PressRow
                key={view.configId}
                label={view.label}
                description={summary.description}
                trailing={<StatusBadge label={summary.statusLabel} tone={summary.tone} />}
                selected={selection?.kind === 'provider' && selection.configId === view.configId}
                onPress={() => setSelection({ kind: 'provider', configId: view.configId })}
                wrap
                testID={`provider-row-${view.configId}`}
              />
            );
          })}
        </Stack>
      )}

      <Stack gap={0}>
        <PressRow
          label="Default route"
          description={routeDescription}
          selected={selection?.kind === 'route'}
          onPress={() => setSelection({ kind: 'route' })}
          wrap
        />
        <PressRow
          label="All models"
          description={formatModelCount(llm.modelOptions.length)}
          selected={selection?.kind === 'models'}
          onPress={() => setSelection({ kind: 'models' })}
          wrap
        />
      </Stack>
    </Stack>
  );

  let detail;
  if (selection?.kind === 'route') {
    detail = (
      <Stack gap={4}>
        <Text variant="title">Default route</Text>
        <DefaultRouteForm llm={llm} />
      </Stack>
    );
  } else if (selection?.kind === 'models') {
    detail = (
      <Stack gap={4}>
        <Text variant="title">All models</Text>
        <ModelBrowser llm={llm} />
      </Stack>
    );
  } else if (selection?.kind === 'provider') {
    detail =
      selectedProvider !== null ? (
        <ProviderDetail
          key={selectedProvider.configId}
          llm={llm}
          view={selectedProvider}
          onRemoved={() => setSelection(null)}
        />
      ) : (
        <Stack gap={3}>
          <Text variant="title">Provider unavailable</Text>
          <Text muted>This provider configuration is no longer present on the daemon.</Text>
          <Inline gap={2}>
            <Button variant="outline" onPress={() => setSelection(null)}>
              Back to providers
            </Button>
          </Inline>
        </Stack>
      );
  } else {
    detail = (
      <Stack gap={5}>
        {llm.catalogLoading ? <LoadingState label="Loading providers" /> : null}
        {llm.catalogEmpty ? (
          <EmptyState
            title="No providers configured"
            message="Add a provider from the list to make models selectable in chat."
          />
        ) : null}
        <Section title="Default route">
          <DefaultRouteForm llm={llm} />
        </Section>
        <Section title="All models">
          <ModelBrowser llm={llm} />
        </Section>
      </Stack>
    );
  }

  return (
    <Stack gap={0} fill>
      <ShellTopBar
        title="Models"
        sidebarOpen={shell.sidebarOpen}
        onToggleSidebar={shell.toggleSidebar}
      />
      <Pane padding={4} fill={false}>
        <ConnectionSection model={llm} />
      </Pane>
      {llm.catalogError !== null ? (
        <Pane padding={4} fill={false}>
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
        </Pane>
      ) : null}
      {llm.catalogLoading ? (
        <LoadingState label="Loading providers" />
      ) : (
        <ListDetail
          list={list}
          detail={detail}
          showDetail={selection !== null}
          onBack={() => setSelection(null)}
        />
      )}
      <ProviderFormSheet
        open={createOpen}
        mode="create"
        llm={llm}
        onClose={() => setCreateOpen(false)}
        onSaved={(configId) => {
          setCreateOpen(false);
          setSelection({ kind: 'provider', configId });
        }}
      />
    </Stack>
  );
});
