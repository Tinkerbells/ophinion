import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { Alert, EmptyState, Inline, LoadingState, Stack, StatusBadge } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

function FeedbackPreview() {
  return (
    <StoryPreview>
      <Stack gap={5}>
        <Inline gap={2}>
          <StatusBadge label="Stale" tone="warning" />
          <StatusBadge label="Unconfirmed" tone="warning" />
          <StatusBadge label="Rejected" tone="danger" />
          <StatusBadge label="Saved" tone="success" />
        </Inline>
        <Alert
          title="Showing the last confirmed copy"
          message="The list has not caught up with the latest change. Refresh when a connection is available."
        />
        <Alert
          title="The change was not saved"
          message="Reason: a newer version of this note exists. Your draft is still here; review it and try again."
        />
        <LoadingState label="Loading saved notes" />
        <EmptyState
          title="Nothing saved yet"
          message="Add your first note to see it here. This list works without a connection."
        />
      </Stack>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Feedback',
  component: FeedbackPreview,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <FeedbackPreview /> };
