import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { useState } from 'react';
import { View } from 'react-native';
import { Button, Text, type ButtonProps } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

type ButtonArgs = Pick<ButtonProps, 'children' | 'variant' | 'size' | 'busy' | 'disabled'>;

function ButtonPreview(args: ButtonArgs) {
  const [presses, setPresses] = useState(0);
  return (
    <StoryPreview>
      <View className="items-center">
        <Button {...args} onPress={() => setPresses((count) => count + 1)} />
        {presses > 0 && (
          <View className="absolute top-full pt-3" aria-live="polite">
            <Text variant="caption" muted>
              Presses: {presses}
            </Text>
          </View>
        )}
      </View>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Button',
  component: Button,
  args: {
    children: 'Apply',
    variant: 'accent',
    size: 'md',
    busy: false,
    disabled: false,
  },
  argTypes: {
    children: { control: 'text' },
    variant: { control: 'select', options: ['accent', 'outline', 'quiet'] },
    size: { control: 'select', options: ['sm', 'md'] },
    busy: { control: 'boolean' },
    disabled: { control: 'boolean' },
  },
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta<ButtonArgs>;

export default meta;

type Story = StoryLiteStoryDefinition<ButtonArgs>;

export const Accent: Story = { render: (args) => <ButtonPreview {...args} /> };
export const Outline: Story = {
  args: { variant: 'outline', children: 'Cancel' },
  render: (args) => <ButtonPreview {...args} />,
};
export const Quiet: Story = {
  args: { variant: 'quiet', children: 'Reset' },
  render: (args) => <ButtonPreview {...args} />,
};
export const Small: Story = {
  args: { size: 'sm', children: 'Small action' },
  render: (args) => <ButtonPreview {...args} />,
};
export const Busy: Story = {
  args: { busy: true, children: 'Saving' },
  render: (args) => <ButtonPreview {...args} />,
};
export const Disabled: Story = {
  args: { disabled: true, children: 'Unavailable' },
  render: (args) => <ButtonPreview {...args} />,
};
