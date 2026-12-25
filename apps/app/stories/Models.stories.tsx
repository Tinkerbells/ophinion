import { useState } from 'react';
import { makeAutoObservable } from 'mobx';
import { observer } from 'mobx-react-lite';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import type {
  CatalogModel,
  ProviderConfig,
  ProviderConfigSnapshot,
  ProviderModelCuration,
  ProviderTypeMetadata,
  Route,
  RoutingConfig,
} from '@ophinion/protocol/llm';
import { Button, Pane, Stack, Text } from '@ophinion/ui';

import type { LlmProviderCatalogView, LlmSettingsModel } from '../src/llm/model';
import { DefaultRouteForm } from '../src/shell/model-settings/default-route-form';
import { ProviderDetail } from '../src/shell/model-settings/provider-detail';
import { ProviderFormSheet } from '../src/shell/model-settings/provider-form-sheet';
import { ModelBrowser } from '../src/shell/model-settings/model-browser';
import { StoryPreview } from './StoryPreview';

const OMP_TYPES: readonly ProviderTypeMetadata[] = [
  {
    type: 'omp',
    label: 'Oh My Pi',
    configFields: [
      {
        kind: 'command',
        key: 'command',
        label: 'Executable',
        required: true,
        defaultValue: 'omp',
      },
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
      {
        kind: 'toggle',
        key: 'hostConsent',
        label: 'Allow host permission tier',
        defaultValue: false,
      },
      { kind: 'secret', key: 'apiKey', label: 'API key' },
      {
        kind: 'text',
        key: 'proxy',
        label: 'Proxy URL',
        placeholder: 'https://proxy.example',
        visibleWhen: { field: 'mode', equals: 'rpc' },
      },
    ],
  },
  {
    type: 'api',
    label: 'API provider',
    configFields: [
      { kind: 'text', key: 'baseUrl', label: 'Base URL', required: true },
      { kind: 'secret', key: 'apiKey', label: 'API key', required: true },
    ],
  },
];

const MODEL_A: CatalogModel = { id: 'model-a', label: 'Model A', supportsTools: false };
const MODEL_B: CatalogModel = { id: 'model-b', label: 'Model B', supportsTools: false };
const MANUAL_MODEL: CatalogModel = {
  id: 'manual-model',
  label: 'Manual model',
  supportsTools: false,
};

function snapshotFor(
  config: ProviderConfig,
  models: readonly CatalogModel[],
): ProviderConfigSnapshot {
  return {
    ...config,
    status: { state: config.enabled ? 'ready' : 'disabled' },
    capabilities: {
      structuredOutput: false,
      streaming: false,
      vision: false,
      toolCalling: false,
      harnessTools: false,
      coreMcpTools: false,
      toolCategories: [],
      permissionTiers: [],
      usageReporting: false,
      costReporting: false,
      modelDiscovery: true,
    },
    catalog: { models: [...models], fetchedAt: '2026-12-25T00:09:00.000Z' },
    consents: { hostTools: false, network: false },
    secretPresence: { apiKey: true },
  };
}

function viewFor(input: {
  readonly config: ProviderConfig;
  readonly models: readonly CatalogModel[];
  readonly typeLabel?: string | null;
  readonly stale?: boolean;
  readonly readOnly?: boolean;
  readonly diagnostic?: string;
}): LlmProviderCatalogView {
  const snapshot = snapshotFor(input.config, input.models);
  return {
    configId: input.config.id,
    config: input.config,
    snapshot,
    typeLabel: input.typeLabel === undefined ? 'Oh My Pi' : input.typeLabel,
    label: input.config.label,
    enabled: input.config.enabled,
    status: snapshot.status.state,
    statusDiagnostic: null,
    diagnostic: input.diagnostic ?? null,
    catalog: snapshot.catalog,
    models: snapshot.catalog.models,
    secretPresence: snapshot.secretPresence,
    stale: input.stale ?? false,
    freshnessReason: input.stale === true ? 'stale-flag' : 'fresh',
    checkedAt: input.stale === true ? '2026-12-25T00:00:00.000Z' : '2026-12-25T00:09:00.000Z',
    unchecked: false,
    refreshing: false,
    testing: false,
    busy: false,
    lastError: null,
    backoffUntil: null,
    syncStatus: 'ready',
    connected: true,
    canMutate: true,
    readOnly: input.readOnly ?? false,
    updatedAt: '2026-12-25T00:08:00.000Z',
  };
}

const OMP_CONFIG: ProviderConfig = {
  id: 'omp-1',
  type: 'omp',
  label: 'OMP local preview',
  enabled: true,
  settings: { command: 'omp', model: 'model-a', mode: 'rpc', timeoutMs: 30000, hostConsent: false },
  tools: { enabled: false, disabledTools: [] },
  models: {
    manual: [{ id: 'manual-model', label: 'Manual model' }],
    hidden: ['hidden-model'],
  },
};

class DemoLlm {
  providerTypes: readonly ProviderTypeMetadata[] = OMP_TYPES;
  connected = true;
  providerSaving = false;
  secretSaving = false;
  providerActionError: string | null = null;
  secretError: string | null = null;
  routing: RoutingConfig | null = null;
  routingError: string | null = null;
  providers: LlmProviderCatalogView[];

  constructor(providers: readonly LlmProviderCatalogView[] = []) {
    this.providers = [...providers];
    makeAutoObservable(this, {}, { autoBind: true });
  }

  clearProviderFeedback(): void {
    this.providerActionError = null;
  }

  clearSecretError(): void {
    this.secretError = null;
  }

  clearRoutingError(): void {}

  providerView(configId: string): LlmProviderCatalogView | null {
    return this.providers.find((provider) => provider.configId === configId) ?? null;
  }

  async saveProvider(
    config: ProviderConfig,
  ): Promise<{ ok: true; snapshot: ProviderConfigSnapshot }> {
    return { ok: true, snapshot: snapshotFor(config, [MODEL_A]) };
  }

  async setProviderSecret(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async clearProviderSecret(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async setProviderModels(
    configId: string,
    models: ProviderModelCuration,
  ): Promise<
    | { ok: true; snapshot: ProviderConfigSnapshot }
    | { ok: false; message: string; fieldErrors: Record<string, string> }
  > {
    const current = this.providerView(configId);
    if (current === null) return { ok: false, message: 'Provider was not found.', fieldErrors: {} };
    const defaultModel = current.config.settings.model;
    if (typeof defaultModel === 'string' && models.hidden.includes(defaultModel)) {
      this.providerActionError = 'The default model cannot be hidden.';
      return {
        ok: false,
        message: 'The default model cannot be hidden.',
        fieldErrors: { 'models.hidden.0': 'The default model cannot be hidden.' },
      };
    }
    this.providerActionError = null;
    const updatedConfig: ProviderConfig = { ...current.config, models };
    return { ok: true, snapshot: snapshotFor(updatedConfig, current.models) };
  }

  async refreshProvider(): Promise<{ ok: true; snapshot: ProviderConfigSnapshot }> {
    return { ok: true, snapshot: snapshotFor(OMP_CONFIG, [MODEL_A, MODEL_B, MANUAL_MODEL]) };
  }

  async testProvider(): Promise<{ ok: true; snapshot: ProviderConfigSnapshot }> {
    return { ok: true, snapshot: snapshotFor(OMP_CONFIG, [MODEL_A, MODEL_B, MANUAL_MODEL]) };
  }

  async setProviderEnabled(configId: string, enabled: boolean): Promise<{ ok: true }> {
    this.providers = this.providers.map((provider) =>
      provider.configId === configId
        ? viewFor({
            config: { ...provider.config, enabled },
            models: provider.models,
            stale: provider.stale,
          })
        : provider,
    );
    return { ok: true };
  }

  async removeProvider(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async setDefaultRoute(route: Route): Promise<{ ok: true }> {
    this.routing = { defaultRoute: route, purposes: {} };
    return { ok: true };
  }
}

function asModel(demo: DemoLlm): LlmSettingsModel {
  return demo as unknown as LlmSettingsModel;
}

const OMP_VIEW = viewFor({ config: OMP_CONFIG, models: [MODEL_A, MODEL_B, MANUAL_MODEL] });

const ProviderDetailPreview = observer(function ProviderDetailPreview() {
  const [llm] = useState(() => new DemoLlm([OMP_VIEW]));
  return (
    <StoryPreview fullscreen>
      <Pane scroll padding={5}>
        <ProviderDetail llm={asModel(llm)} view={llm.providers[0]!} onRemoved={() => {}} />
      </Pane>
    </StoryPreview>
  );
});

const CreateProviderPreview = observer(function CreateProviderPreview() {
  const [llm] = useState(() => new DemoLlm([]));
  const [open, setOpen] = useState(false);
  return (
    <StoryPreview fullscreen>
      <Pane scroll padding={5}>
        <Stack gap={4}>
          <Text variant="title">Provider form preview</Text>
          <Button variant="outline" onPress={() => setOpen(true)}>
            Add provider
          </Button>
          <ProviderFormSheet
            open={open}
            mode="create"
            llm={asModel(llm)}
            onClose={() => setOpen(false)}
            onSaved={() => setOpen(false)}
          />
        </Stack>
      </Pane>
    </StoryPreview>
  );
});

const UnknownProviderPreview = observer(function UnknownProviderPreview() {
  const view = viewFor({
    config: {
      id: 'future-1',
      type: 'future',
      label: 'Future provider',
      enabled: true,
      settings: { endpoint: 'https://example.test' },
      tools: { enabled: false, disabledTools: [] },
    },
    models: [MODEL_A],
    typeLabel: null,
    readOnly: true,
  });
  const [llm] = useState(() => new DemoLlm([view]));
  return (
    <StoryPreview fullscreen>
      <Pane scroll padding={5}>
        <ProviderDetail llm={asModel(llm)} view={view} onRemoved={() => {}} />
      </Pane>
    </StoryPreview>
  );
});

const ModelBrowserPreview = observer(function ModelBrowserPreview() {
  const other = viewFor({
    config: {
      id: 'api-1',
      type: 'api',
      label: 'Remote classroom API',
      enabled: true,
      settings: { baseUrl: 'https://example.test/v1', model: 'shared-model' },
      tools: { enabled: false, disabledTools: [] },
    },
    models: [{ id: 'shared-model', label: 'Shared remote model', supportsTools: false }],
    typeLabel: 'API provider',
    stale: true,
  });
  const [llm] = useState(() => new DemoLlm([OMP_VIEW, other]));
  return (
    <StoryPreview fullscreen>
      <Pane scroll padding={5}>
        <Stack gap={4}>
          <Text variant="title">Model browser preview</Text>
          <ModelBrowser llm={asModel(llm)} />
        </Stack>
      </Pane>
    </StoryPreview>
  );
});

const DefaultRoutePreview = observer(function DefaultRoutePreview() {
  const [llm] = useState(() => new DemoLlm([OMP_VIEW]));
  return (
    <StoryPreview fullscreen>
      <Pane scroll padding={5}>
        <Stack gap={4}>
          <Text variant="title">Default route preview</Text>
          <DefaultRouteForm llm={asModel(llm)} />
        </Stack>
      </Pane>
    </StoryPreview>
  );
});

const meta = {
  title: 'Examples/Models',
  component: ProviderDetailPreview,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const ProviderDetailExample: Story = { render: () => <ProviderDetailPreview /> };
export const CreateProvider: Story = { render: () => <CreateProviderPreview /> };
export const UnknownProvider: Story = { render: () => <UnknownProviderPreview /> };
export const ModelBrowserExample: Story = { render: () => <ModelBrowserPreview /> };
export const DefaultRoute: Story = { render: () => <DefaultRoutePreview /> };
