// New file (not derived from Paseo): accessible select field assembled from shared primitives.

import { InterfaceText as NativeText } from '../../../theme/fonts';
import { useId, useState, type Ref } from 'react';
import { View } from 'react-native';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import AlertCircle from 'lucide-react-native/icons/circle-alert';

import { useLayout } from '../../../environment';
import { localizeMessage, useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { metrics, spacing } from '../../../tokens';
import { PressHighlight } from './button';
import { AnimatedView, useControlMotion } from './control-motion';
import type { FieldInputHandle } from './field';
import { AnchoredMenu } from '../shell/anchored-menu';

export interface SelectFieldOption {
  readonly label: string;
  readonly value: string;
  readonly disabled?: boolean;
}

export interface SelectFieldProps {
  label: string;
  value: string | null;
  options: readonly SelectFieldOption[];
  searchable?: boolean;
  compactLabel?: boolean;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  error?: string | null;
  disabled?: boolean;
  inputRef?: Ref<FieldInputHandle>;
  testID?: string;
}

/** Labelled select backed by the shared anchored menu/sheet and field styling. */
export function SelectField({
  label,
  value,
  options,
  searchable,
  compactLabel,
  onChange,
  placeholder,
  description,
  error = null,
  disabled = false,
  inputRef,
  testID,
}: SelectFieldProps) {
  const colors = useTheme();
  const t = useMessages();
  const { controlHeight } = useLayout();
  const [open, setOpen] = useState(false);
  const errorId = `select-error-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const errorText = error ? localizeMessage(error, t) : null;
  const selected = options.find((option) => option.value === value);
  let selectedLabel = placeholder ?? t('chooseOption');
  if (selected !== undefined) selectedLabel = selected.label;
  let state: 'rest' | 'focused' | 'error' = 'rest';
  if (error) state = 'error';
  else if (open) state = 'focused';
  const motionStyle = useControlMotion({ hovered: state !== 'rest', properties: ['borderColor'] });
  let borderColor = colors.borderControl;
  if (state === 'error') borderColor = colors.statusDanger;
  else if (state === 'focused') borderColor = colors.borderFocus;
  let borderClass = 'border-borderControl';
  if (error) borderClass = 'border-statusDanger';
  else if (open) borderClass = 'border-borderFocus';
  const frameStyle = [
    { minHeight: controlHeight, borderColor, backgroundColor: colors.surface1 },
    motionStyle,
  ];

  const trigger = (
    <PressHighlight
      ref={inputRef as never}
      onPress={() => setOpen((current) => !current)}
      disabled={disabled}
      accessibilityLabel={`${label}: ${selectedLabel}`}
      accessibilityHint={errorText ?? description}
      accessibilityState={{ expanded: open, disabled }}
      testID={testID}
      className="min-w-0 flex-1 flex-row items-center gap-2 rounded-md px-0"
      style={{ minHeight: controlHeight }}
      hoverStyle={null}
      highlightStyle={null}
    >
      <NativeText
        className={[
          'min-w-0 flex-1 text-body',
          value === null || selected === undefined ? 'text-foregroundMuted' : 'text-foreground',
        ].join(' ')}
      >
        {selectedLabel}
      </NativeText>
      <View accessible={false} className="shrink-0 items-center justify-center">
        <ChevronDown size={metrics.iconSize.sm} color={colors.foregroundMuted} />
      </View>
    </PressHighlight>
  );

  const menuOptions = options.map((option) => ({
    value: option.value,
    label: option.label,
    disabled: option.disabled === true,
  }));

  return (
    <View
      className="relative w-full gap-2"
      style={open ? { zIndex: 10 } : undefined}
      testID={testID ? `${testID}-field` : undefined}
    >
      {!compactLabel && (
        <View className="gap-1">
          <NativeText className="text-label font-medium text-foreground">{label}</NativeText>
          {description ? (
            <NativeText className="text-caption text-foregroundMuted">{description}</NativeText>
          ) : null}
        </View>
      )}
      <AnimatedView
        className={[
          'relative flex-row items-center gap-2 rounded-md border bg-surface1 px-3',
          borderClass,
        ].join(' ')}
        style={[frameStyle, open ? { zIndex: 10 } : null]}
      >
        <AnchoredMenu
          open={open}
          onClose={() => setOpen(false)}
          trigger={trigger}
          label={label}
          options={menuOptions}
          searchable={searchable}
          value={value ?? undefined}
          onSelect={onChange}
          fullWidth
          fullWidthInset={spacing[3] + metrics.borderWidth}
        />
      </AnimatedView>
      {errorText ? (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2"
        >
          <View accessible={false} style={{ paddingTop: spacing[1] }}>
            <AlertCircle size={metrics.iconSize.sm} color={colors.statusDanger} />
          </View>
          <NativeText nativeID={errorId} className="flex-1 text-label text-statusDanger">
            {errorText}
          </NativeText>
        </View>
      ) : null}
    </View>
  );
}
