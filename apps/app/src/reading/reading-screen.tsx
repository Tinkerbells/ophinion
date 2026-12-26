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
  useLayout,
  Stack,
  Text,
  type Appearance,
} from '@ophinion/ui';

import type { ReadingSettings } from './model';
import { useReadingModel } from './provider';

type TextSize = 'standard' | 'larger';

const APPEARANCE_OPTIONS: readonly { readonly label: string; readonly value: Appearance }[] = [
  { label: 'System', value: 'system' },
  { label: 'Light', value: 'light' },
  { label: 'Dark', value: 'dark' },
  { label: 'Paper', value: 'paper' },
];

const TEXT_SIZE_OPTIONS: readonly { readonly label: string; readonly value: TextSize }[] = [
  { label: 'Standard', value: 'standard' },
  { label: 'Larger', value: 'larger' },
];

const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
  paper: 'Paper',
};

const APPEARANCE_DETAILS: Record<Appearance, string> = {
  system: 'Follows your device appearance.',
  light: 'Neutral white surfaces with dark ink.',
  dark: 'Dark surfaces with high-contrast light ink.',
  paper: 'A warm parchment appearance with dark ink.',
};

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
  const draft = model.preview;
  const { compact } = useLayout();

  return (
    <Pane scroll padding={compact ? 4 : 6}>
      <Stack gap={6}>
        <Stack gap={2}>
          <Text variant="sectionTitle">Reading preferences</Text>
          <Text variant="label" muted>
            These preferences reset when you close the app.
          </Text>
        </Stack>
        <SettingsGroup>
          <Text variant="title">Appearance</Text>
          <Stack gap={1}>
            <Text>{APPEARANCE_LABELS[draft.appearance]}</Text>
            <Text variant="label" muted>
              {APPEARANCE_DETAILS[draft.appearance]}
            </Text>
          </Stack>
          <Inline>
            <Button onPress={model.edit}>Edit preferences</Button>
          </Inline>
        </SettingsGroup>
        <Stack gap={4}>
          <Inline>
            <Text variant="sectionTitle">Reading sample</Text>
            <Text variant="label" muted>
              {draft.large ? 'Larger' : 'Standard'}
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
  const draft = model.preview;
  const draftSize: TextSize = draft.large ? 'larger' : 'standard';
  return (
    <AdaptiveModalSheet
      open={model.draft !== null}
      title="Edit reading preferences"
      onClose={model.cancel}
      footer={
        <Inline gap={2}>
          <Button variant="quiet" onPress={model.cancel}>
            Cancel
          </Button>
          <Button onPress={model.apply}>Apply</Button>
        </Inline>
      }
    >
      <Stack gap={6}>
        <Text muted>Preview changes here. Choose Apply to use them for this session.</Text>
        <SegmentedControl
          label="Appearance"
          options={APPEARANCE_OPTIONS}
          value={draft.appearance}
          onChange={(appearance) => model.update({ appearance })}
        />
        <SegmentedControl
          label="Reading text"
          options={TEXT_SIZE_OPTIONS}
          value={draftSize}
          onChange={(size) => model.update({ large: size === 'larger' })}
        />
        <Field
          label="Reading sample"
          value={draft.sample}
          onChangeText={(sample) => model.update({ sample })}
          error={model.error}
          multiline
          large={draft.large}
          placeholder="Write or paste a short passage to preview."
        />
      </Stack>
      <AdaptiveModalSheet
        open={model.confirming}
        title="Discard changes?"
        onClose={model.resume}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={model.resume}>
              Keep editing
            </Button>
            <Button onPress={model.discard}>Discard changes</Button>
          </Inline>
        }
      >
        <Text>
          Your appearance, reading text and sample edits have not been applied. Discard them to
          return to the previous session preferences.
        </Text>
      </AdaptiveModalSheet>
    </AdaptiveModalSheet>
  );
});
