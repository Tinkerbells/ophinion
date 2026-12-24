import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { Field, Inline, SearchField, SegmentedControl, Stack } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

type FormArgs = {
  readonly initialError?: string | null;
};

function FormPreview({ initialError = null }: FormArgs) {
  const [query, setQuery] = useState('');
  const [note, setNote] = useState('');
  const [choice, setChoice] = useState<'system' | 'light' | 'dark' | 'paper'>('system');
  return (
    <StoryPreview>
      <Stack gap={5}>
        <SegmentedControl
          label="Appearance"
          options={[
            { label: 'System', value: 'system' },
            { label: 'Light', value: 'light' },
            { label: 'Dark', value: 'dark' },
            { label: 'Paper', value: 'paper' },
          ]}
          value={choice}
          onChange={setChoice}
        />
        <SearchField
          label="Search examples"
          value={query}
          onChangeText={setQuery}
          placeholder="Try stale or rejected"
        />
        <Field
          label="Composer draft"
          value={note}
          onChangeText={setNote}
          error={initialError}
          multiline
          placeholder="Write a note for the workspace preview."
        />
        <Inline gap={2}>
          <Field label="Short label" value={query} onChangeText={setQuery} />
        </Inline>
      </Stack>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Form',
  component: FormPreview,
  args: { initialError: null },
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta<FormArgs>;

export default meta;

type Story = StoryLiteStoryDefinition<FormArgs>;

export const Default: Story = { render: (args) => <FormPreview {...args} /> };
export const WithError: Story = {
  args: { initialError: 'Enter a reading sample before applying.' },
  render: (args) => <FormPreview {...args} />,
};
