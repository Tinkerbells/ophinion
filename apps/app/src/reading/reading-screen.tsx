// New file (not derived from Paseo): session reading preferences surface and editor.

import { useState } from 'react';
import { observer } from 'mobx-react-lite';
import {
  AdaptiveModalSheet,
  Button,
  Field,
  Inline,
  ListDetail,
  PressRow,
  Screen,
  Section,
  SegmentedControl,
  Stack,
  StatusBadge,
  Text,
  type Appearance,
} from '@ophinion/ui';

import type { ReadingSettings } from './model';
import { useReadingModel } from './provider';

type Pane = 'appearance' | 'reading';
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
  light: 'Warm near-white surfaces with dark ink.',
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
  const [selected, setSelected] = useState<Pane | null>(null);
  const active: Pane = selected ?? 'appearance';
  const applied = model.applied;
  const draft = model.draft ?? applied;
  const editing = model.draft !== null;
  const draftSize: TextSize = draft.large ? 'larger' : 'standard';

  const list = (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text variant="title">Reading preferences</Text>
        <Text muted>Preview appearance and reading text against a real passage.</Text>
      </Stack>
      <Stack gap={0}>
        <PressRow
          label="Appearance"
          selected={active === 'appearance'}
          onPress={() => setSelected('appearance')}
        />
        <PressRow
          label="Reading"
          selected={active === 'reading'}
          onPress={() => setSelected('reading')}
        />
      </Stack>
      <Text variant="caption" muted>
        Session settings only. Nothing is sent or saved.
      </Text>
    </Stack>
  );

  const detail = (
    <Stack gap={6}>
      <Stack gap={2}>
        <Text variant="title">{active === 'appearance' ? 'Appearance' : 'Reading'}</Text>
        <Text muted>
          {active === 'appearance'
            ? 'Choose light, dark, system or warm paper for every surface.'
            : 'Adjust text size and the sample passage used to preview your settings.'}
        </Text>
      </Stack>

      <Section title="Current session choice">
        <Stack gap={3}>
          <Inline gap={2}>
            <Text variant="label" muted>
              Appearance
            </Text>
            <StatusBadge label={APPEARANCE_LABELS[applied.appearance]} />
          </Inline>
          <Inline gap={2}>
            <Text variant="label" muted>
              Reading text
            </Text>
            <StatusBadge label={applied.large ? 'Larger' : 'Standard'} />
          </Inline>
          <Text muted>{APPEARANCE_DETAILS[applied.appearance]}</Text>
        </Stack>
      </Section>

      <Section title="Reading sample">
        <SamplePassage settings={applied} size={applied.large ? 'larger' : 'standard'} />
      </Section>

      <Inline gap={2}>
        <Button onPress={model.edit}>Edit preferences</Button>
      </Inline>
      <Text variant="caption" muted>
        Applied for this session only. These preferences reset when you close the app.
      </Text>
    </Stack>
  );

  return (
    <Screen>
      <ListDetail
        list={list}
        detail={detail}
        showDetail={selected !== null}
        onBack={() => setSelected(null)}
      />
      <AdaptiveModalSheet
        open={editing}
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
          <Text muted>
            Changes preview immediately in this editor and on the page behind it. Nothing changes
            until you choose Apply.
          </Text>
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
          <Text variant="caption" muted>
            Preview only. Apply keeps these settings for this session; Discard restores the applied
            values.
          </Text>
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
    </Screen>
  );
});
