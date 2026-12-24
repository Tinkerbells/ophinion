import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { ListDetail, PressRow, Screen, Section, Stack, StatusBadge, Text } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

function LayoutPreview() {
  const [selected, setSelected] = useState<'appearance' | 'reading' | null>(null);
  const active = selected ?? 'appearance';
  const list = (
    <Stack gap={4}>
      <Text variant="title">Workspace preview</Text>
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
    </Stack>
  );
  const detail = (
    <Stack gap={5}>
      <Text variant="title">{active === 'appearance' ? 'Appearance' : 'Reading'}</Text>
      <Section title="Current session choice">
        <Stack gap={3}>
          <StatusBadge label="Session only" />
          <Text measure>
            This layout switches between one pane and two panes at 600 logical units while keeping
            the selected section and draft state.
          </Text>
        </Stack>
      </Section>
    </Stack>
  );
  return (
    <StoryPreview fullscreen>
      <Screen>
        <ListDetail
          list={list}
          detail={detail}
          showDetail={selected !== null}
          onBack={() => setSelected(null)}
        />
      </Screen>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Layout',
  component: LayoutPreview,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <LayoutPreview /> };
