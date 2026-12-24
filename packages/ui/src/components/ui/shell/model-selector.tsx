// New file (not derived from Paseo).

import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import { useLayout } from '../../../environment';
import { useTheme } from '../../../theme';
import { metrics } from '../../../tokens';
import { Button, PressHighlight } from '../controls/button';
import { LoadingState, StatusBadge } from '../feedback';
import { Text } from '../layout';
import { AnchoredMenu, type AnchoredMenuOption } from './anchored-menu';
import { safeModelReason } from './safe-reason';
import type { ModelOption, ModelSelection } from './types';

export interface ModelSelectorProps {
  /** A null catalog is loading, while an empty catalog has finished loading. */
  models: readonly ModelOption[] | null;
  selection: ModelSelection;
  onChange(next: ModelSelection): void;
  onConfigure?: () => void;
  busy?: boolean;
  disabled?: boolean;
  openSignal?: number;
}

const EMPTY_LEVELS: readonly string[] = [];
const MODEL_REASON_FALLBACK = 'This model is currently unavailable.';

function safeReason(raw: string | undefined): string {
  return safeModelReason(raw, MODEL_REASON_FALLBACK);
}
function resolveSelection(models: readonly ModelOption[], selection: ModelSelection) {
  const selectedModel =
    selection.modelId === undefined
      ? undefined
      : models.find((model) => model.id === selection.modelId);
  const selectedMissing = selection.modelId !== undefined && selectedModel === undefined;
  const levels = selectedModel?.reasoningLevels ?? EMPTY_LEVELS;
  const selectedLevel = selection.reasoningLevel;
  const effectiveLevel =
    selectedLevel !== undefined && levels.includes(selectedLevel) ? selectedLevel : levels[0];
  const showReasoning = selectedModel?.status === 'ready' && levels.length > 0;
  let modelLabel = 'Select a model';
  if (selectedModel) modelLabel = selectedModel.label;
  else if (selectedMissing) modelLabel = 'Unavailable model';
  let unavailableReason: string | undefined;
  if (selectedModel?.status === 'unavailable') {
    unavailableReason = safeReason(selectedModel.unavailableReason);
  } else if (selectedMissing) {
    unavailableReason = 'The selected model is no longer available in this catalog.';
  }
  return {
    effectiveLevel,
    levels,
    modelLabel,
    modelState: unavailableReason ? ', unavailable' : '',
    showReasoning,
    unavailableReason,
  };
}
interface SelectorTriggerProps {
  label: string;
  value: string;
  accessibilityLabel: string;
  open: boolean;
  disabled: boolean;
  busy: boolean;
  onPress: () => void;
}
function SelectorTrigger(props: SelectorTriggerProps) {
  const { label, value, accessibilityLabel, open, disabled, busy, onPress } = props;
  const colors = useTheme();
  const { controlHeight, touch } = useLayout();
  return (
    <PressHighlight
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ expanded: open, disabled: disabled || busy, busy }}
      className="flex-row items-center gap-2 rounded-lg border border-borderControl bg-transparent px-3"
      style={{
        minHeight: controlHeight,
        minWidth: touch ? controlHeight : undefined,
        maxWidth: '100%',
        flexShrink: 1,
      }}
    >
      <Text variant="caption" muted>
        {label}
      </Text>
      <View className="min-w-0 shrink">
        <Text variant="label">{value}</Text>
      </View>
      <View accessible={false} className="items-center justify-center">
        <ChevronDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />
      </View>
    </PressHighlight>
  );
}
/** Per-session model and reasoning selector. Writes only through `onChange`. */
export function ModelSelector({ models, ...props }: ModelSelectorProps) {
  if (models === null)
    return (
      <View>
        <LoadingState label="Loading models" />
      </View>
    );
  return <LoadedSelector {...props} models={models} />;
}

function LoadedSelector(props: ModelSelectorProps & { models: readonly ModelOption[] }) {
  const {
    models,
    selection,
    onChange,
    onConfigure,
    busy = false,
    disabled = false,
    openSignal = 0,
  } = props;
  const [openMenu, setOpenMenu] = useState<'model' | 'reasoning' | null>(null);
  const handledOpenSignal = useRef(openSignal);
  const rootRef = useRef<View>(null);
  const resolved = resolveSelection(models, selection);
  const inactive = disabled || busy;

  useEffect(() => {
    if (inactive || models.length === 0 || (openMenu === 'reasoning' && !resolved.showReasoning)) {
      setOpenMenu(null);
    }
  }, [inactive, models.length, openMenu, resolved.showReasoning]);

  useEffect(() => {
    if (handledOpenSignal.current === openSignal) return;
    handledOpenSignal.current = openSignal;
    if (inactive) return;
    if (models.length > 0) {
      setOpenMenu('model');
      return;
    }
    const node: unknown = rootRef.current;
    if (typeof HTMLElement !== 'undefined' && node instanceof HTMLElement) {
      node.querySelector<HTMLButtonElement>('button[aria-label="Configure"]')?.focus();
    }
  }, [inactive, models.length, openSignal]);
  function openMenuFor(menu: 'model' | 'reasoning'): void {
    if (!inactive) setOpenMenu(menu);
  }
  function closeMenu(menu: 'model' | 'reasoning'): void {
    setOpenMenu((current) => (current === menu ? null : current));
  }
  function selectModel(value: string): void {
    const next = models.find((model) => model.id === value);
    if (!next || next.status !== 'ready') return;
    const level = next.reasoningLevels?.[0];
    onChange(
      level === undefined ? { modelId: next.id } : { modelId: next.id, reasoningLevel: level },
    );
    setOpenMenu(null);
  }
  function selectReasoningLevel(value: string): void {
    onChange({ ...selection, reasoningLevel: value });
    setOpenMenu(null);
  }

  if (models.length === 0) {
    return (
      <View ref={rootRef} className="gap-2">
        <View className="flex-row flex-wrap items-center gap-2">
          <SelectorTrigger
            label="Model"
            value="Not configured"
            accessibilityLabel="Model: not configured"
            open={false}
            disabled
            busy={busy}
            onPress={() => openMenuFor('model')}
          />
          {onConfigure ? (
            <Button variant="outline" size="sm" onPress={onConfigure} disabled={inactive}>
              Configure
            </Button>
          ) : null}
        </View>
        <Text variant="caption" muted>
          No models are configured for this session. Configure a provider to choose a model.
        </Text>
      </View>
    );
  }

  const modelOptions: readonly AnchoredMenuOption[] = models.map((model) => ({
    value: model.id,
    label: model.label,
    description:
      model.status === 'unavailable'
        ? `Unavailable: ${safeReason(model.unavailableReason)}`
        : undefined,
    disabled: model.status !== 'ready',
  }));
  const reasoningOptions: readonly AnchoredMenuOption[] = resolved.levels.map((level) => ({
    value: level,
    label: level,
  }));
  const reasoningLabel = resolved.effectiveLevel ?? 'Default';

  return (
    <View ref={rootRef} className="gap-2">
      <View className="flex-row flex-wrap items-center gap-2">
        <AnchoredMenu
          open={openMenu === 'model'}
          onClose={() => closeMenu('model')}
          trigger={
            <SelectorTrigger
              label="Model"
              value={resolved.modelLabel}
              accessibilityLabel={`Model: ${resolved.modelLabel}${resolved.modelState}`}
              open={openMenu === 'model'}
              disabled={disabled}
              busy={busy}
              onPress={() => openMenuFor('model')}
            />
          }
          label="Model"
          options={modelOptions}
          value={selection.modelId}
          onSelect={selectModel}
        />
        {resolved.showReasoning ? (
          <AnchoredMenu
            open={openMenu === 'reasoning'}
            onClose={() => closeMenu('reasoning')}
            trigger={
              <SelectorTrigger
                label="Reasoning"
                value={reasoningLabel}
                accessibilityLabel={`Reasoning: ${reasoningLabel}`}
                open={openMenu === 'reasoning'}
                disabled={disabled}
                busy={busy}
                onPress={() => openMenuFor('reasoning')}
              />
            }
            label="Reasoning level"
            options={reasoningOptions}
            value={resolved.effectiveLevel}
            onSelect={selectReasoningLevel}
          />
        ) : null}
      </View>
      {resolved.unavailableReason ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <StatusBadge label="Unavailable" tone="danger" />
          <Text variant="caption" muted>
            {resolved.unavailableReason}
          </Text>
          {onConfigure ? (
            <Button variant="outline" size="sm" onPress={onConfigure} disabled={inactive}>
              Configure
            </Button>
          ) : null}
        </View>
      ) : null}
      {selection.modelId === undefined ? (
        <Text variant="caption" muted>
          Choose a model for this session.
        </Text>
      ) : null}
    </View>
  );
}
