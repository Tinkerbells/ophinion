// Adapted from T3 Code, apps/web/src/components/settings/TypographySettings.tsx.
// Copyright (c) 2026 T3 Tools Inc. MIT; see THIRD_PARTY_NOTICES.md.
import { Field } from './field';
import { useState, useEffect, useRef } from 'react';
import { View, Text as Sample } from 'react-native';
import RotateCcw from 'lucide-react-native/icons/rotate-ccw';
import { defaultFonts, metrics, type FontRole, type FontPreferences } from '../../../tokens';
import { useMessages } from '../../../messages';
import { useTheme } from '../../../theme';
import { useFontStyle } from '../../../theme/fonts';
import {
  canListFonts,
  fontFamilies,
  manualFontEntry,
  isAvailable,
  isFixedWidth,
  listFonts,
  supportsSmoothing,
} from '../../../theme/font-platform';
import { Inline, SettingsGroup, Stack, Text } from '../layout';
import { Button, IconButton } from './button';
import { Disclosure } from './disclosure';
import { SelectField } from './select';
import { Switch } from './switch';

interface FontSettingsProps {
  fonts: FontPreferences;
  onChange: (patch: Partial<FontPreferences>) => void;
}
const DESCRIPTIONS = {
  interface: 'fontDesInterface',
  prompt: 'fontDesPrompt',
  code: 'fontDesCode',
} as const;
const FONT_TITLES = {
  interface: 'fontInterface',
  prompt: 'fontPrompt',
  code: 'fontCode',
  codeMono: 'fontMonospaceName',
} as const;
const FONT_SAMPLES = {
  interface: 'fontSampleInterface',
  prompt: 'fontSamplePrompt',
} as const;
const sizes = (min: number) =>
  Array.from({ length: 9 }, (_, i) => ({ label: `${min + i} px`, value: String(min + i) }));
const textSizes = sizes(12);
const codeSizes = sizes(10);

function FamilyInput({
  label,
  value,
  placeholder,
  onChange,
  error,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (name: string) => void;
  error: string | null;
}) {
  const [draft, setDraft] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const apply = useRef(onChange);
  apply.current = onChange;
  useEffect(() => {
    setDraft(value);
    return () => clearTimeout(timer.current);
  }, [value]);
  function commit(name: string) {
    clearTimeout(timer.current);
    apply.current(name.trim());
  }
  return (
    <Field
      compactLabel
      label={label}
      value={draft}
      placeholder={placeholder}
      autoCapitalize="none"
      autoCorrect={false}
      maxLength={200}
      onChangeText={(name) => {
        setDraft(name);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => commit(name), 400);
      }}
      onEscape={() => {
        clearTimeout(timer.current);
        setDraft(value);
        apply.current(value);
      }}
      onBlur={() => commit(draft)}
      onSubmitEditing={() => commit(draft)}
      error={error}
    />
  );
}
function FontRow({
  role,
  fonts,
  onChange,
  families,
}: FontSettingsProps & { role: FontRole; families: string[] }) {
  const colors = useTheme();
  const t = useMessages();
  const value = fonts[role];
  const initial = defaultFonts[role];
  const fixed = role === 'code';
  const title = t(fixed && !fonts.separate ? FONT_TITLES.codeMono : FONT_TITLES[role]);
  const [error, setError] = useState<string | null>(null);
  const preview = useFontStyle(role);
  const familyProps = {
    label: t('fontFamily', { font: title }),
    value: value.family,
    error,
    onChange: (family: string) => {
      if (family && !isAvailable(family)) {
        setError(t('fontUnavailable'));
        return;
      }
      if (fixed && family && !isFixedWidth(family)) {
        setError(t('fontFixedWidth'));
        return;
      }
      setError(null);
      if (value.family !== family) onChange({ [role]: { ...value, family } });
    },
  };
  const placeholder = fixed ? t('fontMonospace') : t('fontSystemDefault');
  const options = [
    { label: placeholder, value: '' },
    ...families.map((family) => ({ label: family, value: family })),
  ];
  if (value.family && !families.includes(value.family))
    options.push({ label: value.family, value: value.family });
  return (
    <Stack gap={3}>
      <View className="flex-row flex-wrap items-center gap-3">
        <View style={{ flexGrow: 1, flexBasis: 210, minWidth: 0 }} className="gap-1">
          <Inline>
            <Text variant="title">{title}</Text>
            {value.family || value.size !== initial.size ? (
              <IconButton
                label={t('fontReset', { font: title })}
                size="sm"
                icon={<RotateCcw size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
                onPress={() => {
                  setError(null);
                  onChange({ [role]: initial });
                }}
              />
            ) : null}
          </Inline>
          <Text muted variant="caption">
            {t(DESCRIPTIONS[role])}
          </Text>
        </View>
        <View
          style={{ flexBasis: 272, flexGrow: 1, minWidth: 0 }}
          className="flex-row flex-wrap items-start gap-2"
        >
          <View className="min-w-0 flex-1" style={{ minWidth: 116 }}>
            {manualFontEntry && families === fontFamilies ? (
              <FamilyInput {...familyProps} placeholder={placeholder} />
            ) : (
              <SelectField searchable compactLabel {...familyProps} options={options} />
            )}
          </View>
          <View style={{ width: 96 }}>
            <SelectField
              compactLabel
              label={t('fontSize', { font: title })}
              value={String(value.size)}
              options={fixed ? codeSizes : textSizes}
              onChange={(size) => onChange({ [role]: { ...value, size: Number(size) } })}
            />
          </View>
        </View>
      </View>
      <View className="rounded-md bg-surface1 p-3">
        <Sample style={[preview, { color: colors.foreground }]}>
          {role === 'code' ? 'const next = queue.shift();' : t(FONT_SAMPLES[role])}
        </Sample>
      </View>
    </Stack>
  );
}

export function FontSettings(props: FontSettingsProps) {
  const t = useMessages();
  const { fonts, onChange } = props;
  const [advanced, setAdvanced] = useState(fonts.separate);
  const [families, setFamilies] = useState(fontFamilies);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  async function discover() {
    setLoading(true);
    try {
      const available = await listFonts();
      if (available.length) setFamilies(available);
      setFailed(!available.length);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <Stack gap={3}>
      <Inline>
        <Text variant="sectionTitle">{t('typography')}</Text>
        {canListFonts && families === fontFamilies && (
          <Button variant="quiet" size="sm" busy={loading} onPress={() => void discover()}>
            {t('showInstalledFonts')}
          </Button>
        )}
      </Inline>
      {failed && (
        <Text variant="label" muted>
          {t('fontAccessHelp')}
        </Text>
      )}
      <SettingsGroup>
        <FontRow role="interface" families={families} {...props} />
        {fonts.separate && <FontRow role="prompt" families={families} {...props} />}
        <FontRow role="code" families={families} {...props} />
        <Switch
          label={t('wordWrap')}
          description={t('wordWrapHelp')}
          checked={fonts.wrap}
          onCheckedChange={(wrap) => onChange({ wrap })}
        />
        <Disclosure
          label={t('advanced')}
          expanded={advanced}
          onToggle={() => setAdvanced(!advanced)}
        >
          <Stack gap={3}>
            <Switch
              label={t('separateFonts')}
              description={t('separateFontsHelp')}
              checked={fonts.separate}
              onCheckedChange={(separate) => onChange({ separate })}
            />
            {supportsSmoothing && (
              <Switch
                label={t('fontSmoothing')}
                description={t('fontSmoothingHelp')}
                checked={fonts.smoothing}
                onCheckedChange={(smoothing) => onChange({ smoothing })}
              />
            )}
          </Stack>
        </Disclosure>
      </SettingsGroup>
    </Stack>
  );
}
