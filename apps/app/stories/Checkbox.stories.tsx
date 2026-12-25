import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { Checkbox, Stack, Text } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

type CheckboxArgs = {
  readonly initialChecked?: boolean;
  readonly disabled?: boolean;
};

function CheckboxPreview({ initialChecked = false, disabled = false }: CheckboxArgs) {
  const [workedExamples, setWorkedExamples] = useState(initialChecked);
  const [selfExplain, setSelfExplain] = useState(false);
  const selected = [workedExamples, selfExplain].filter(Boolean).length;

  return (
    <StoryPreview>
      <Stack gap={4}>
        <Text variant="title">Study preferences</Text>
        <Text variant="caption" muted>
          {selected} of 2 selected. Changes stay in this preview.
        </Text>
        <Stack gap={1}>
          <Checkbox
            testID="checkbox-worked-examples"
            checked={workedExamples}
            onCheckedChange={setWorkedExamples}
            label="Show worked examples first"
            description="See a complete example first, then try one on your own."
            disabled={disabled}
          />
          <Checkbox
            testID="checkbox-self-explain"
            checked={selfExplain}
            onCheckedChange={setSelfExplain}
            label="Ask for self-explanation"
            description="Prompt a short reason before revealing feedback."
          />
        </Stack>
      </Stack>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Checkbox',
  component: CheckboxPreview,
  args: { initialChecked: false, disabled: false },
  argTypes: {
    initialChecked: { control: 'boolean' },
    disabled: { control: 'boolean' },
  },
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta<CheckboxArgs>;

export default meta;

type Story = StoryLiteStoryDefinition<CheckboxArgs>;

export const Default: Story = { render: (args) => <CheckboxPreview {...args} /> };
export const Disabled: Story = {
  args: { disabled: true },
  render: (args) => <CheckboxPreview {...args} />,
};
