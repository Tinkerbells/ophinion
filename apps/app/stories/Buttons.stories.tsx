import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { Button, Inline, type ButtonProps } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

type ButtonArgs = Pick<ButtonProps, 'children' | 'variant' | 'size' | 'busy' | 'disabled'>;

function ButtonPreview(args: ButtonArgs) {
  return (
    <StoryPreview>
      <Inline gap={2}>
        <Button {...args} onPress={() => undefined} />
      </Inline>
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
