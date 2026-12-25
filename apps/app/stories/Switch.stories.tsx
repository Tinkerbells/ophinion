import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { Stack, Switch, Text } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

type SwitchArgs = {
  readonly initialChecked?: boolean;
  readonly disabled?: boolean;
};

function SwitchPreview({ initialChecked = false, disabled = false }: SwitchArgs) {
  const [reminders, setReminders] = useState(initialChecked);
  const [interleaving, setInterleaving] = useState(true);

  return (
    <StoryPreview>
      <Stack gap={4}>
        <Text variant="title">Session feedback</Text>
        <Text variant="caption" muted>
          {reminders ? 'Reminders on' : 'Reminders off'} ·{' '}
          {interleaving ? 'Interleaving on' : 'Interleaving off'}. Changes stay in this preview.
        </Text>
        <Stack gap={1}>
          <Switch
            testID="switch-reminders"
            checked={reminders}
            onCheckedChange={setReminders}
            label="Spaced repetition reminders"
            description="Prompt a review when a concept is due."
            disabled={disabled}
          />
          <Switch
            testID="switch-interleaving"
            checked={interleaving}
            onCheckedChange={setInterleaving}
            label="Interleave practice topics"
            description="Mix related concepts in the same session."
          />
        </Stack>
      </Stack>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Switch',
  component: SwitchPreview,
  args: { initialChecked: false, disabled: false },
  argTypes: {
    initialChecked: { control: 'boolean' },
    disabled: { control: 'boolean' },
  },
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta<SwitchArgs>;

export default meta;

type Story = StoryLiteStoryDefinition<SwitchArgs>;

export const Default: Story = { render: (args) => <SwitchPreview {...args} /> };
export const Disabled: Story = {
  args: { disabled: true },
  render: (args) => <SwitchPreview {...args} />,
};
