/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/provider-settings/internal/provider-models.tsx, discovered-models.ts,
 * shown-models.ts, use-shown-models.ts and provider-refresh.tsx (model search, last list while
 * refreshing, selection controls and checked state adapted to Ophinion manual/hidden curation).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  Field,
  Inline,
  PressRow,
  SearchField,
  Section,
  Stack,
  Text,
  type FieldInputHandle,
  useMessages,
} from '@ophinion/ui';

import type { LlmProviderCatalogView, LlmSettingsModel } from '../../llm/model';
import {
  addManualModel,
  curationOf,
  filterProviderModels,
  hideModelId,
  isDefaultProviderModel,
  removeManualModel,
  showModelId,
  validateManualModelInput,
  type ManualModelValidationResult,
} from './model-settings-model';

export interface ProviderModelsPanelProps {
  readonly llm: LlmSettingsModel;
  readonly view: LlmProviderCatalogView;
}

const EMPTY_ERRORS: ManualModelValidationResult['errors'] = Object.freeze({});

function focusLater(target: FieldInputHandle | null | undefined): void {
  if (target === null || target === undefined) return;
  setTimeout(() => target.focus(), 0);
}

export const ProviderModelsPanel = observer(function ProviderModelsPanel({
  llm,
  view,
}: ProviderModelsPanelProps) {
  const t = useMessages();
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addId, setAddId] = useState('');
  const [addLabel, setAddLabel] = useState('');
  const [addErrors, setAddErrors] = useState<ManualModelValidationResult['errors']>(EMPTY_ERRORS);
  const [addMessage, setAddMessage] = useState<string | null>(null);
  const addIdRef = useRef<FieldInputHandle | null>(null);
  const addLabelRef = useRef<FieldInputHandle | null>(null);

  const canMutate = view.canMutate;
  const canEdit = canMutate && !view.readOnly;
  const curation = curationOf(view.config);
  const hidden = curation.hidden;
  const manual = curation.manual;
  const filtered = filterProviderModels(view.models, query);

  async function runCuration(
    actionId: string,
    next: ReturnType<typeof hideModelId>,
  ): Promise<void> {
    if (pending !== null) return;
    setPending(actionId);
    await llm.setProviderModels(view.configId, next);
    setPending(null);
  }

  function openAddModel(): void {
    setAddId('');
    setAddLabel('');
    setAddErrors(EMPTY_ERRORS);
    setAddMessage(null);
    setAddOpen(true);
  }

  async function submitAddModel(): Promise<void> {
    if (pending !== null) return;
    const existingIds = [
      ...view.models.map((model) => model.id),
      ...manual.map((model) => model.id),
      ...hidden,
    ];
    const validation = validateManualModelInput({ id: addId, label: addLabel }, existingIds, t);
    if (validation.errors.id !== undefined || validation.errors.label !== undefined) {
      setAddErrors(validation.errors);
      if (validation.errors.id !== undefined) focusLater(addIdRef.current);
      else focusLater(addLabelRef.current);
      return;
    }
    const next = addManualModel(curation, {
      id: validation.id,
      ...(validation.label !== undefined ? { label: validation.label } : {}),
    });
    setPending('add');
    const result = await llm.setProviderModels(view.configId, next);
    setPending(null);
    if (!result.ok) {
      const manualIdKey = Object.keys(result.fieldErrors).find(
        (key) => key.startsWith('models.manual.') && key.endsWith('.id'),
      );
      const idError =
        (manualIdKey !== undefined ? result.fieldErrors[manualIdKey] : undefined) ??
        result.fieldErrors['models.manual'] ??
        result.fieldErrors.models;
      if (idError !== undefined) {
        setAddErrors({ id: idError });
        focusLater(addIdRef.current);
      } else {
        setAddMessage(result.message);
      }
      return;
    }
    setAddOpen(false);
  }

  return (
    <Stack gap={5}>
      <Section
        title={t('models')}
        trailing={
          <Button
            size="sm"
            variant="outline"
            onPress={() => void llm.refreshProvider(view.configId)}
            busy={view.refreshing}
            disabled={!canMutate || view.busy || pending !== null}
          >
            {t('refreshAction')}
          </Button>
        }
      >
        <Stack gap={3}>
          {view.models.length > 0 ? (
            <SearchField
              label={t('searchProviderModels')}
              value={query}
              onChangeText={setQuery}
              placeholder={t('searchByModelOrId')}
              clearLabel={t('clearProviderModelSearch')}
            />
          ) : null}
          {view.models.length === 0 ? (
            <Text muted>{t(view.refreshing ? 'refreshingModels' : 'noReportedModels')}</Text>
          ) : null}
          {view.models.length > 0 && filtered.length === 0 ? (
            <Text muted>{t('noResults')}</Text>
          ) : null}
          {view.models.length > 0 && filtered.length > 0 ? (
            <Stack gap={0}>
              {filtered.map((model) => {
                const hideId = `hide:${model.id}`;
                const description = isDefaultProviderModel(view.config, model.id)
                  ? t('defaultModelSuffix', { id: model.id })
                  : model.id;
                return (
                  <PressRow
                    key={model.id}
                    label={model.label.length > 0 ? model.label : model.id}
                    description={description}
                    identifier
                    wrap
                    trailing={
                      <Button
                        size="sm"
                        variant="outline"
                        onPress={() => void runCuration(hideId, hideModelId(curation, model.id))}
                        busy={pending === hideId}
                        disabled={!canEdit || pending !== null}
                      >
                        {t('hideAction')}
                      </Button>
                    }
                  />
                );
              })}
            </Stack>
          ) : null}
        </Stack>
      </Section>

      <Section
        title={t('manualModels')}
        trailing={
          <Button
            size="sm"
            variant="outline"
            onPress={openAddModel}
            disabled={!canEdit || pending !== null}
          >
            {t('addModel')}
          </Button>
        }
      >
        {manual.length === 0 ? (
          <Text muted>{t('noManualModels')}</Text>
        ) : (
          <Stack gap={0}>
            {manual.map((entry) => {
              const removeId = `manual:${entry.id}`;
              return (
                <PressRow
                  key={entry.id}
                  label={
                    entry.label !== undefined && entry.label.length > 0 ? entry.label : entry.id
                  }
                  identifier
                  description={
                    hidden.includes(entry.id) ? t('hiddenSuffix', { id: entry.id }) : entry.id
                  }
                  wrap
                  trailing={
                    <Button
                      size="sm"
                      variant="outline"
                      onPress={() =>
                        void runCuration(removeId, removeManualModel(curation, entry.id))
                      }
                      busy={pending === removeId}
                      disabled={!canEdit || pending !== null}
                    >
                      {t('removeAction')}
                    </Button>
                  }
                />
              );
            })}
          </Stack>
        )}
      </Section>

      {hidden.length > 0 ? (
        <Section title={t('hiddenModels')}>
          <Stack gap={0}>
            {hidden.map((id) => {
              const showId = `show:${id}`;
              return (
                <PressRow
                  key={id}
                  label={id}
                  wrap
                  trailing={
                    <Button
                      size="sm"
                      variant="outline"
                      onPress={() => void runCuration(showId, showModelId(curation, id))}
                      busy={pending === showId}
                      disabled={!canEdit || pending !== null}
                    >
                      {t('showAction')}
                    </Button>
                  }
                />
              );
            })}
          </Stack>
        </Section>
      ) : null}

      <AdaptiveModalSheet
        open={addOpen}
        title={t('addManualModel')}
        onClose={() => setAddOpen(false)}
        dismissible={pending === null}
        footer={
          <Inline gap={2}>
            <Button variant="quiet" onPress={() => setAddOpen(false)} disabled={pending !== null}>
              {t('cancel')}
            </Button>
            <Button
              onPress={() => void submitAddModel()}
              busy={pending === 'add'}
              disabled={!canEdit || pending !== null}
            >
              {t('addModel')}
            </Button>
          </Inline>
        }
      >
        <Stack gap={4}>
          <Text muted>{t('manualModelsHelp')}</Text>
          <Field
            label={t('modelId')}
            value={addId}
            onChangeText={(value) => {
              setAddId(value);
              setAddErrors((current) =>
                current.id === undefined ? current : { ...current, id: undefined },
              );
              setAddMessage(null);
            }}
            error={addErrors.id ?? null}
            inputRef={addIdRef}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="next"
            onSubmitEditing={() => focusLater(addLabelRef.current)}
          />
          <Field
            label={t('modelLabelOptional')}
            value={addLabel}
            onChangeText={(value) => {
              setAddLabel(value);
              setAddErrors((current) =>
                current.label === undefined ? current : { ...current, label: undefined },
              );
              setAddMessage(null);
            }}
            error={addErrors.label ?? null}
            inputRef={addLabelRef}
            returnKeyType="done"
            onSubmitEditing={() => void submitAddModel()}
          />
          {addMessage ? <Alert title={t('modelNotAdded')} message={addMessage} /> : null}
        </Stack>
      </AdaptiveModalSheet>
    </Stack>
  );
});
