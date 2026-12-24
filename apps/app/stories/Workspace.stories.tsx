// New file (not derived from Paseo): StoryLite workspace preview of public design-system controls.

import { useState } from 'react';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import { StoryPreview } from './StoryPreview';
import {
  AdaptiveModalSheet,
  Alert,
  Button,
  EmptyState,
  Field,
  IconButton,
  Inline,
  ListDetail,
  LoadingState,
  PressRow,
  Screen,
  SearchField,
  Section,
  SegmentedControl,
  Stack,
  StatusBadge,
  Text,
  useTheme,
  type Appearance,
} from '@ophinion/ui';
import { metrics } from '@ophinion/ui/tokens';
import RotateCcw from 'lucide-react-native/icons/rotate-ccw';
import Send from 'lucide-react-native/icons/send';

type ExampleId = 'stale' | 'unconfirmed' | 'rejected' | 'error' | 'loading' | 'empty';

interface WorkspaceExample {
  readonly id: ExampleId;
  readonly label: string;
  readonly summary: string;
}

const EXAMPLES: readonly WorkspaceExample[] = [
  {
    id: 'stale',
    label: 'Stale note',
    summary: 'Content that has not caught up with the latest change.',
  },
  {
    id: 'unconfirmed',
    label: 'Unconfirmed change',
    summary: 'A local edit that is visible while it waits to be saved.',
  },
  {
    id: 'rejected',
    label: 'Rejected change',
    summary: 'A change refused with a safe public reason.',
  },
  {
    id: 'error',
    label: 'Unavailable service',
    summary: 'A recoverable error with a next step.',
  },
  {
    id: 'loading',
    label: 'Loading notes',
    summary: 'A readable loading state.',
  },
  {
    id: 'empty',
    label: 'Empty list',
    summary: 'A quiet starting point before content exists.',
  },
];

const APPEARANCE_OPTIONS: readonly { readonly label: string; readonly value: Appearance }[] = [
  { label: 'System', value: 'system' },
  { label: 'Light', value: 'light' },
  { label: 'Dark', value: 'dark' },
  { label: 'Paper', value: 'paper' },
];

function ExampleFeedback({ id }: { readonly id: ExampleId }) {
  if (id === 'stale') {
    return (
      <Stack gap={3}>
        <Inline gap={2}>
          <StatusBadge label="Stale" tone="warning" />
          <Text variant="label" muted>
            Not confirmed up to date
          </Text>
        </Inline>
        <Alert
          title="Showing the last confirmed copy"
          message="The list has not caught up with the latest change. Refresh when a connection is available."
        />
      </Stack>
    );
  }
  if (id === 'unconfirmed') {
    return (
      <Stack gap={3}>
        <Inline gap={2}>
          <StatusBadge label="Unconfirmed" tone="warning" />
          <Text variant="label" muted>
            Waiting for acknowledgement
          </Text>
        </Inline>
        <Alert
          title="Visible but not saved yet"
          message="Your change appears here immediately. Keep this screen open until it is confirmed."
        />
      </Stack>
    );
  }
  if (id === 'rejected') {
    return (
      <Stack gap={3}>
        <Inline gap={2}>
          <StatusBadge label="Rejected" tone="danger" />
          <Text variant="label" muted>
            Not recorded
          </Text>
        </Inline>
        <Alert
          title="The change was not saved"
          message="Reason: a newer version of this note exists. Your draft is still here; review it and try again."
        />
      </Stack>
    );
  }
  if (id === 'error') {
    return (
      <Stack gap={3}>
        <Inline gap={2}>
          <StatusBadge label="Error" tone="danger" />
          <Text variant="label" muted>
            Service unavailable
          </Text>
        </Inline>
        <Alert
          title="Could not load this section"
          message="The local service is not available. Check that the daemon is running, then try again."
        />
      </Stack>
    );
  }
  if (id === 'loading') {
    return <LoadingState label="Loading saved notes" />;
  }
  return (
    <EmptyState
      title="Nothing saved yet"
      message="Add your first note to see it here. This list works without a connection."
    />
  );
}

interface WorkspaceContentProps {
  readonly appearance: Appearance;
  readonly onAppearanceChange: (appearance: Appearance) => void;
}

function WorkspaceContent({ appearance, onAppearanceChange }: WorkspaceContentProps) {
  const colors = useTheme();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ExampleId | null>(null);
  const [draft, setDraft] = useState('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetNote, setSheetNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempts, setAttempts] = useState(0);

  const active: ExampleId = selected ?? 'stale';
  const activeExample = EXAMPLES.find((example) => example.id === active) ?? EXAMPLES[0];
  const needle = query.trim().toLowerCase();
  const filtered = EXAMPLES.filter(
    (example) =>
      needle.length === 0 ||
      example.label.toLowerCase().includes(needle) ||
      example.summary.toLowerCase().includes(needle),
  );

  const list = (
    <Stack gap={5}>
      <Stack gap={2}>
        <Text variant="title">Workspace preview</Text>
        <Text muted>StoryLite preview. Every example stays local and needs no daemon.</Text>
      </Stack>
      <SegmentedControl
        label="Preview appearance"
        options={APPEARANCE_OPTIONS}
        value={appearance}
        onChange={onAppearanceChange}
      />
      <SearchField
        label="Search examples"
        value={query}
        onChangeText={setQuery}
        placeholder="Try stale, rejected or loading"
      />
      {filtered.length > 0 ? (
        <Stack gap={0}>
          {filtered.map((example) => (
            <PressRow
              key={example.id}
              label={example.label}
              selected={active === example.id}
              onPress={() => setSelected(example.id)}
            />
          ))}
        </Stack>
      ) : (
        <EmptyState
          title="No matching examples"
          message="Try a different word or clear the search to see every state."
        />
      )}
      <Text variant="caption" muted>
        Session preview only. Nothing is sent or saved.
      </Text>
    </Stack>
  );

  const detail = activeExample ? (
    <Stack gap={6}>
      <Stack gap={2}>
        <Text variant="title">{activeExample.label}</Text>
        <Text muted>{activeExample.summary}</Text>
      </Stack>
      <ExampleFeedback id={activeExample.id} />
      <Section title="Action feedback">
        <Stack gap={3}>
          <Inline gap={2}>
            <Button busy={saving} onPress={() => setAttempts((count) => count + 1)}>
              Save example
            </Button>
            <Button variant="outline" onPress={() => setSaving((value) => !value)}>
              {saving ? 'Finish save' : 'Show saving'}
            </Button>
            <Button disabled onPress={() => setAttempts((count) => count + 1)}>
              Disabled action
            </Button>
          </Inline>
          <Text variant="label" muted>
            Recorded attempts: {attempts}
          </Text>
        </Stack>
      </Section>
      <Section title="Workspace and composer">
        <Stack gap={4}>
          <Stack gap={2}>
            <Inline gap={2}>
              <StatusBadge label="Unconfirmed" tone="warning" />
              <Text variant="label" muted>
                Draft message
              </Text>
            </Inline>
            <Text muted>
              Your draft stays visible while you change appearance, search examples or open the
              review sheet.
            </Text>
          </Stack>
          <Field
            label="Composer draft"
            value={draft}
            onChangeText={setDraft}
            multiline
            placeholder="Write a note or question for the workspace preview."
          />
          <Inline gap={2}>
            <Button
              onPress={() => setSheetOpen(true)}
              icon={<Send size={metrics.iconSize.sm} color={colors.onAccent} />}
            >
              Review draft
            </Button>
            <IconButton
              label="Clear composer draft"
              onPress={() => setDraft('')}
              icon={<RotateCcw size={metrics.iconSize.sm} color={colors.foregroundMuted} />}
            />
          </Inline>
          <Text variant="caption" muted>
            Presentation example only. No message is sent to a daemon, plugin or network.
          </Text>
        </Stack>
      </Section>
    </Stack>
  ) : null;

  return (
    <Screen>
      <ListDetail
        list={list}
        detail={detail}
        showDetail={selected !== null}
        onBack={() => setSelected(null)}
      />
      <AdaptiveModalSheet
        open={sheetOpen}
        title="Review draft"
        onClose={() => setSheetOpen(false)}
        footer={
          <Inline gap={2}>
            <Button variant="outline" onPress={() => setSheetOpen(false)}>
              Close
            </Button>
          </Inline>
        }
      >
        <Stack gap={6}>
          <Text muted>
            Check the composed message and the current overlay appearance before returning to the
            workspace. Closing keeps the draft.
          </Text>
          <SegmentedControl
            label="Overlay appearance"
            options={APPEARANCE_OPTIONS}
            value={appearance}
            onChange={onAppearanceChange}
          />
          <Field
            label="Review note"
            value={sheetNote}
            onChangeText={setSheetNote}
            multiline
            placeholder="Add a note while previewing the overlay."
          />
          <Text variant="caption" muted>
            The draft outside this sheet is unchanged when the overlay closes.
          </Text>
        </Stack>
      </AdaptiveModalSheet>
    </Screen>
  );
}

function WorkspaceDemo() {
  const [appearance, setAppearance] = useState<Appearance>('light');
  return (
    <StoryPreview appearance={appearance} fullscreen>
      <WorkspaceContent appearance={appearance} onAppearanceChange={setAppearance} />
    </StoryPreview>
  );
}

const meta = {
  title: 'Examples/Workspace',
  component: WorkspaceDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <WorkspaceDemo /> };
