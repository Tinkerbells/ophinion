import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { AdaptiveModalSheet, Button, Field, Inline, Stack, Text } from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

function OverlayPreview() {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  return (
    <StoryPreview>
      <Stack gap={4}>
        <Text muted>Open the focused task and its nested confirmation.</Text>
        <Inline gap={2}>
          <Button onPress={() => setOpen(true)}>Open sheet</Button>
        </Inline>
        <AdaptiveModalSheet
          open={open}
          title="Review draft"
          onClose={() => setOpen(false)}
          footer={
            <Inline gap={2}>
              <Button variant="quiet" onPress={() => setConfirming(true)}>
                Discard
              </Button>
              <Button onPress={() => setOpen(false)}>Keep draft</Button>
            </Inline>
          }
        >
          <Stack gap={4}>
            <Text muted>Changes stay in this preview until you keep or discard them.</Text>
            <Field
              label="Review note"
              value={note}
              onChangeText={setNote}
              multiline
              placeholder="Add a note while previewing the overlay."
            />
          </Stack>
          <AdaptiveModalSheet
            open={confirming}
            title="Discard changes?"
            onClose={() => setConfirming(false)}
            footer={
              <Inline gap={2}>
                <Button variant="outline" onPress={() => setConfirming(false)}>
                  Keep editing
                </Button>
                <Button
                  onPress={() => {
                    setNote('');
                    setOpen(false);
                    setConfirming(false);
                  }}
                >
                  Discard changes
                </Button>
              </Inline>
            }
          >
            <Text>The review note will be cleared.</Text>
          </AdaptiveModalSheet>
        </AdaptiveModalSheet>
      </Stack>
    </StoryPreview>
  );
}

const meta = {
  title: 'Components/Overlay',
  component: OverlayPreview,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <OverlayPreview /> };
