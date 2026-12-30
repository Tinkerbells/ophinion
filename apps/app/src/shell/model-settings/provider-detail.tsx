/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/provider-detail.tsx, provider-detail-page.tsx,
 * provider-detail-sheet.tsx, provider-notice.tsx and provider-refresh.tsx.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useState } from 'react';
import { observer } from 'mobx-react-lite';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Inline,
  Section,
  Stack,
  StatusBadge,
  Switch,
  Text,
  useMessages,
} from '@ophinion/ui';

import type { LlmProviderCatalogView, LlmSettingsModel } from '../../llm/model';
import { providerFreshnessPresentation, providerStatusPresentation } from './model-settings-model';
import { ProviderFormSheet } from './provider-form-sheet';
import { ProviderModelsPanel } from './provider-models-panel';

export interface ProviderDetailProps {
  readonly llm: LlmSettingsModel;
  readonly view: LlmProviderCatalogView;
  readonly onRemoved: () => void;
}

function uniqueMessages(values: readonly (string | null | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  const messages: string[] = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    messages.push(trimmed);
  }
  return messages;
}

export const ProviderDetail = observer(function ProviderDetail({
  llm,
  view,
  onRemoved,
}: ProviderDetailProps) {
  const [editOpen, setEditOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const t = useMessages();

  const status = providerStatusPresentation(view.enabled ? view.status : 'disabled', t);
  const freshness = providerFreshnessPresentation(view, Date.now(), t);
  const canMutate = view.canMutate && !view.readOnly;
  const diagnostics = uniqueMessages([
    view.diagnostic,
    view.statusDiagnostic,
    view.lastError?.message,
  ]);
  const fallbackStatus =
    view.status === 'ready' || view.status === 'disabled' ? null : status.message;
  const diagnosticMessage = diagnostics.length > 0 ? diagnostics.join(' ') : fallbackStatus;
  const configurationEntries = Object.entries(view.config.settings);

  async function confirmRemove(): Promise<void> {
    if (removing) return;
    setRemoving(true);
    setRemoveError(null);
    const result = await llm.removeProvider(view.configId);
    setRemoving(false);
    if (result.ok) {
      setRemoveOpen(false);
      onRemoved();
      return;
    }
    setRemoveError(result.message);
  }

  return (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text variant="sectionTitle">{view.label}</Text>
        <Inline gap={2}>
          <StatusBadge label={status.label} tone={status.tone} />
          {view.readOnly ? <StatusBadge label={t('readOnlyBadge')} tone="warning" /> : null}
          {freshness.badges.map((badge) => (
            <StatusBadge key={badge.label} label={badge.label} tone={badge.tone} />
          ))}
        </Inline>
        <Text variant="caption" muted>
          {t('providerTypeMeta', {
            type: view.typeLabel ?? view.config.type,
            typeId: view.config.type,
            id: view.configId,
          })}
        </Text>
        <Text variant="caption" muted>
          {`${freshness.checkedLabel}. ${freshness.detail}`}
        </Text>
        {view.updatedAt !== null ? (
          <Text variant="caption" muted>
            {t('configUpdated', { date: view.updatedAt })}
          </Text>
        ) : null}
      </Stack>

      {view.readOnly ? (
        <Alert title={t('unknownProviderTypeTitle')} message={t('unknownProviderTypeMessage')} />
      ) : null}
      {diagnosticMessage !== null ? (
        <Alert
          title={view.status === 'ready' ? t('providerDiagnostic') : status.label}
          message={diagnosticMessage}
        />
      ) : null}
      {llm.providerActionError !== null ? (
        <Alert title={t('providerChangeNotApplied')} message={llm.providerActionError} />
      ) : null}

      <Section title={t('providerControls')}>
        <Stack gap={3}>
          <Switch
            label={t('enabledLabel')}
            description={t('enabledDescription')}
            checked={view.enabled}
            onCheckedChange={(enabled) => void llm.setProviderEnabled(view.configId, enabled)}
            disabled={!canMutate || view.busy || llm.providerSaving}
          />
          <Inline gap={2}>
            <Button
              variant="outline"
              onPress={() => setEditOpen(true)}
              disabled={!canMutate || view.busy}
            >
              {t('editAction')}
            </Button>
            <Button
              variant="outline"
              onPress={() => void llm.testProvider(view.configId)}
              busy={view.testing}
              disabled={!view.canMutate || view.busy}
            >
              {t('testAction')}
            </Button>
            <Button
              variant="quiet"
              onPress={() => {
                setRemoveError(null);
                setRemoveOpen(true);
              }}
              disabled={!canMutate || view.busy}
            >
              {t('removeProvider')}
            </Button>
          </Inline>
          <Text variant="caption" muted>
            {t('providerTestHelp')}
          </Text>
        </Stack>
      </Section>

      {view.readOnly ? (
        <Section title={t('configurationSection')}>
          {configurationEntries.length === 0 ? (
            <Text muted>{t('noEditableSettings')}</Text>
          ) : (
            <Stack gap={2}>
              {configurationEntries.map(([key, value]) => (
                <Text key={key} variant="caption" muted>
                  {`${key}: ${String(value)}`}
                </Text>
              ))}
            </Stack>
          )}
        </Section>
      ) : null}

      <ProviderModelsPanel llm={llm} view={view} />

      <ProviderFormSheet
        open={editOpen}
        mode="edit"
        llm={llm}
        existing={view}
        onClose={() => setEditOpen(false)}
        onSaved={() => setEditOpen(false)}
      />

      <AdaptiveModalSheet
        open={removeOpen}
        title={t('removeProvider')}
        onClose={() => setRemoveOpen(false)}
        dismissible={!removing}
        footer={
          <Inline gap={2}>
            <Button variant="quiet" onPress={() => setRemoveOpen(false)} disabled={removing}>
              {t('cancel')}
            </Button>
            <Button onPress={() => void confirmRemove()} busy={removing} disabled={removing}>
              {t('removeProvider')}
            </Button>
          </Inline>
        }
      >
        <Stack gap={3}>
          <Text>{t('removeProviderBody', { label: view.label })}</Text>
          {removeError !== null ? (
            <Alert title={t('providerNotRemoved')} message={removeError} />
          ) : null}
        </Stack>
      </AdaptiveModalSheet>
    </Stack>
  );
});
