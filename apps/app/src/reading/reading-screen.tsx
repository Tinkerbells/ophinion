// New file (not derived from Paseo): session reading preferences surface and editor.

import { observer } from 'mobx-react-lite';
import {
  AdaptiveModalSheet,
  Button,
  Field,
  Inline,
  Pane,
  SegmentedControl,
  SettingsGroup,
  localizeMessage,
  useLayout,
  useMessages,
  Stack,
  Text,
  type Appearance,
} from '@ophinion/ui';

import type { ReadingSettings } from './model';
import { useReadingModel } from './provider';

type TextSize = 'standard' | 'larger';

const APPEARANCE_VALUES: readonly Appearance[] = ['system', 'light', 'dark', 'paper'];
const TEXT_SIZE_VALUES: readonly TextSize[] = ['standard', 'larger'];

const APPEARANCE_LABELS = {
  system: 'modeSystem',
  light: 'modeLight',
  dark: 'modeDark',
  paper: 'themePaper',
} as const;

const APPEARANCE_DETAILS = {
  system: 'appearanceSystemDetail',
  light: 'appearanceLightDetail',
  dark: 'appearanceDarkDetail',
  paper: 'appearancePaperDetail',
} as const;

function SamplePassage({
  settings,
  size,
}: {
  readonly settings: ReadingSettings;
  readonly size: TextSize;
}) {
  const paragraphs = settings.sample.split(/\n{2,}/).filter((paragraph) => paragraph.length > 0);
  return (
    <Stack gap={3}>
      {paragraphs.map((paragraph, index) => (
        <Text key={index} variant={size === 'larger' ? 'large' : 'body'} measure>
          {paragraph}
        </Text>
      ))}
    </Stack>
  );
}

export const ReadingScreen = observer(function ReadingScreen() {
  const model = useReadingModel();
  const t = useMessages();
  const draft = model.preview;
  const { compact } = useLayout();

  return (
    <Pane scroll padding={compact ? 4 : 6}>
      <Stack gap={6}>
        <Stack gap={2}>
          <Text variant="sectionTitle">{t('readingPreferences')}</Text>
          <Text variant="label" muted>
            {t('readingResetNote')}
          </Text>
        </Stack>
        <SettingsGroup>
          <Text variant="title">{t('appearance')}</Text>
          <Stack gap={1}>
            <Text>{t(APPEARANCE_LABELS[draft.appearance])}</Text>
            <Text variant="label" muted>
              {t(APPEARANCE_DETAILS[draft.appearance])}
            </Text>
          </Stack>
          <Inline>
            <Button onPress={model.edit}>{t('editPreferences')}</Button>
          </Inline>
        </SettingsGroup>
        <Stack gap={4}>
          <Inline>
            <Text variant="sectionTitle">{t('readingSample')}</Text>
            <Text variant="label" muted>
              {t(draft.large ? 'larger' : 'standard')}
            </Text>
          </Inline>
          <SamplePassage settings={draft} size={draft.large ? 'larger' : 'standard'} />
        </Stack>
      </Stack>
    </Pane>
  );
});

export const ReadingEditor = observer(function ReadingEditor() {
  const model = useReadingModel();
  const t = useMessages();
  const draft = model.preview;
  const draftSize: TextSize = draft.large ? 'larger' : 'standard';
  const appearanceOptions = APPEARANCE_VALUES.map((value) => ({
    label: t(APPEARANCE_LABELS[value]),
    value,
  }));
  const textSizeOptions = TEXT_SIZE_VALUES.map((value) => ({
    label: t(value === 'larger' ? 'larger' : 'standard'),
    value,
  }));
  return (
    <AdaptiveModalSheet
      open={model.draft !== null}
      title={t('editReadingPreferences')}
      onClose={model.cancel}
      footer={
        <Inline gap={2}>
          <Button variant="quiet" onPress={model.cancel}>
            {t('cancel')}
          </Button>
          <Button onPress={model.apply}>{t('applyAction')}</Button>
        </Inline>
      }
    >
      <Stack gap={6}>
        <Text muted>{t('readingPreviewHelp')}</Text>
        <SegmentedControl
          label={t('appearance')}
          options={appearanceOptions}
          value={draft.appearance}
          onChange={(appearance) => model.update({ appearance })}
        />
        <SegmentedControl
          label={t('readingText')}
          options={textSizeOptions}
          value={draftSize}
          onChange={(size) => model.update({ large: size === 'larger' })}
        />
        <Field
          label={t('readingSample')}
          value={draft.sample}
          onChangeText={(sample) => model.update({ sample })}
          error={model.error ? localizeMessage(model.error, t) : null}
          multiline
          large={draft.large}
          placeholder={t('readingSamplePlaceholder')}
        />
      </Stack>
      <AdaptiveModalSheet
        open={model.confirming}
        title={t('discardChangesTitle')}
        onClose={model.resume}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={model.resume}>
              {t('keepEditing')}
            </Button>
            <Button onPress={model.discard}>{t('discardChanges')}</Button>
          </Inline>
        }
      >
        <Text>{t('discardChangesBody')}</Text>
      </AdaptiveModalSheet>
    </AdaptiveModalSheet>
  );
});
