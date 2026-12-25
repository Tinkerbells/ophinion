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
} from '@ophinion/ui';

import type { LlmProviderCatalogView, LlmSettingsModel } from '../../llm/model';
import {
  addManualModel,
  curationOf,
  filterProviderModels,
  hideModelId,
  isDefaultProviderModel,
  providerFreshnessPresentation,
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
  const freshness = providerFreshnessPresentation(view);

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
    const validation = validateManualModelInput({ id: addId, label: addLabel }, existingIds);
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
    <Stack gap={4}>
      <Section
        title="Models"
        trailing={
          <Inline gap={2}>
            <Button
              size="sm"
              variant="outline"
              onPress={() => void llm.refreshProvider(view.configId)}
              busy={view.refreshing}
              disabled={!canMutate || view.busy || pending !== null}
            >
              Refresh
            </Button>
          </Inline>
        }
      >
        <Stack gap={3}>
          <Text variant="caption" muted>
            {`${freshness.checkedLabel}. ${freshness.detail}`}
          </Text>
          {view.models.length > 0 ? (
            <SearchField
              label="Search provider models"
              value={query}
              onChangeText={setQuery}
              placeholder="Search by model or id"
              clearLabel="Clear provider model search"
            />
          ) : null}
          {view.models.length === 0 ? (
            <Text muted>
              {view.refreshing
                ? 'Refreshing models. Existing data stays visible when the refresh completes.'
                : 'No models have been reported for this provider yet. Test or refresh it to discover models.'}
            </Text>
          ) : null}
          {view.models.length > 0 && filtered.length === 0 ? (
            <Text muted>No models match this search.</Text>
          ) : null}
          {view.models.length > 0 && filtered.length > 0 ? (
            <Stack gap={0}>
              {filtered.map((model) => {
                const hideId = `hide:${model.id}`;
                const description = isDefaultProviderModel(view.config, model.id)
                  ? `${model.id} · Default model`
                  : model.id;
                return (
                  <PressRow
                    key={model.id}
                    label={model.label.length > 0 ? model.label : model.id}
                    description={description}
                    wrap
                    trailing={
                      <Button
                        size="sm"
                        variant="outline"
                        onPress={() => void runCuration(hideId, hideModelId(curation, model.id))}
                        busy={pending === hideId}
                        disabled={!canEdit || pending !== null}
                      >
                        Hide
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
        title="Manual models"
        trailing={
          <Button
            size="sm"
            variant="outline"
            onPress={openAddModel}
            disabled={!canEdit || pending !== null}
          >
            Add model
          </Button>
        }
      >
        {manual.length === 0 ? (
          <Text muted>No manual models have been added.</Text>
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
                  description={`${entry.id}${hidden.includes(entry.id) ? ' · Hidden' : ''}`}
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
                      Remove
                    </Button>
                  }
                />
              );
            })}
          </Stack>
        )}
      </Section>

      {hidden.length > 0 ? (
        <Section title="Hidden models">
          <Stack gap={0}>
            {hidden.map((id) => {
              const showId = `show:${id}`;
              return (
                <PressRow
                  key={id}
                  label={id}
                  description="Hidden from model selection"
                  wrap
                  trailing={
                    <Button
                      size="sm"
                      variant="outline"
                      onPress={() => void runCuration(showId, showModelId(curation, id))}
                      busy={pending === showId}
                      disabled={!canEdit || pending !== null}
                    >
                      Show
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
        title="Add manual model"
        onClose={() => setAddOpen(false)}
        dismissible={pending === null}
        footer={
          <Inline gap={2}>
            <Button variant="quiet" onPress={() => setAddOpen(false)} disabled={pending !== null}>
              Cancel
            </Button>
            <Button
              onPress={() => void submitAddModel()}
              busy={pending === 'add'}
              disabled={!canEdit || pending !== null}
            >
              Add model
            </Button>
          </Inline>
        }
      >
        <Stack gap={4}>
          <Text muted>
            Manual entries appear alongside discovered models in this provider's catalog.
          </Text>
          <Field
            label="Model id"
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
          />
          <Field
            label="Model label (optional)"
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
          {addMessage ? <Alert title="Model not added" message={addMessage} /> : null}
        </Stack>
      </AdaptiveModalSheet>
    </Stack>
  );
});
