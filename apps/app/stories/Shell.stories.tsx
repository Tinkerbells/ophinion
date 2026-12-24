import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { ShellModel } from '../src/shell/model';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  Alert,
  Button,
  EmptyState,
  Inline,
  ModelSelector,
  Pane,
  SessionWorkspace,
  ShellFrame,
  ShellSidebar,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
  useLayout,
  type ModelOption,
  type ModelSelection,
  type ShellMessage,
  type ShellOverlay,
  type ShellSessionSummary,
} from '@ophinion/ui';
import { StoryPreview } from './StoryPreview';

interface ShellDemoProps {
  readonly initialSidebarOpen?: boolean;
  readonly initialContextRequested?: boolean;
  readonly initialSessions?: readonly ShellSessionSummary[];
  readonly initialMessages?: readonly ShellMessage[];
  readonly initialDraft?: string;
  readonly initialBusy?: boolean;
  readonly initialModels?: readonly ModelOption[];
  readonly initialSelection?: ModelSelection;
  readonly initialFailure?: string | null;
  readonly initialSessionsStatus?: 'ready' | 'loading' | 'error';
  readonly loadingModels?: boolean;
  readonly scheduledSwitch?: boolean;
}

const READY_MODEL: ModelOption = {
  id: 'model-a',
  label: 'Tutor model',
  providerLabel: 'Local preview',
  status: 'ready',
  reasoningLevels: ['quick', 'deep'],
};

const SECOND_MODEL: ModelOption = {
  id: 'model-b',
  label: 'Writing coach',
  providerLabel: 'Local preview',
  status: 'ready',
  reasoningLevels: ['concise'],
};

const UNAVAILABLE_MODEL: ModelOption = {
  id: 'model-off',
  label: 'Research model',
  providerLabel: 'Local preview',
  status: 'unavailable',
  unavailableReason: 'unreachable',
};

const DEFAULT_SESSIONS: readonly ShellSessionSummary[] = [
  { id: 'algebra', title: 'Algebra foundations' },
  { id: 'cells', title: 'Cell respiration', busy: true },
  { id: 'essay', title: 'Essay feedback' },
];

const DEFAULT_MESSAGES: readonly ShellMessage[] = [
  { id: 'm1', role: 'learner', text: 'Why does a quadratic graph have a vertex?' },
  {
    id: 'm2',
    role: 'assistant',
    text: 'A vertex is where the curve changes direction. Completing the square makes that turning point visible.',
  },
];

const LONG_MESSAGES: readonly ShellMessage[] = Array.from({ length: 18 }, (_, index) => ({
  id: `long-${index}`,
  role: index % 2 === 0 ? ('learner' as const) : ('assistant' as const),
  text: `Transcript line ${index + 1}. This preview fills the workspace so scroll following and review states can be checked.`,
}));

const ShellDemoContent = observer(function ShellDemoContent({
  initialSidebarOpen = true,
  initialContextRequested = true,
  initialSessions = DEFAULT_SESSIONS,
  initialMessages = DEFAULT_MESSAGES,
  initialDraft = '',
  initialBusy = false,
  initialModels = [READY_MODEL, SECOND_MODEL, UNAVAILABLE_MODEL],
  initialSelection = { modelId: 'model-a', reasoningLevel: 'quick' },
  initialFailure = null,
  initialSessionsStatus = 'ready',
  loadingModels = false,
  scheduledSwitch = false,
}: ShellDemoProps) {
  const layout = useLayout();
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const [contextRequested, setContextRequested] = useState(initialContextRequested);
  const [overlay, setOverlay] = useState<ShellOverlay>(null);
  const [search, setSearch] = useState('');
  const [sessions] = useState(initialSessions);
  const [sessionsStatus, setSessionsStatus] = useState(initialSessionsStatus);
  const [shell] = useState(() => {
    const model = new ShellModel();
    model.updateModelCatalog(initialModels);
    const first = initialSessions[0]?.id ?? '';
    model.setDraft(first, initialDraft);
    model.selectModel(first, initialSelection);
    return model;
  });
  const [activeId, setActiveId] = useState(initialSessions[0]?.id ?? '');
  const [messages, setMessages] = useState(initialMessages);
  const draft = shell.draftFor(activeId);
  const setDraft = (value: string) => shell.setDraft(activeId, value);
  const [busy, setBusy] = useState(initialBusy);
  const models = shell.modelCatalog;
  const selection = shell.modelSelectionFor(activeId);
  const [failureMessage, setFailureMessage] = useState(initialFailure);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [view, setView] = useState<'workspace' | 'reading'>('workspace');
  const timerRef = useRef<number | null>(null);
  const activeSession = sessions.find((session) => session.id === activeId);

  useEffect(
    () => () => {
      clearTimeout(timerRef.current ?? undefined);
    },
    [],
  );

  // Simulate an external route change, including while a modal blocks background controls.
  useEffect(() => {
    if (!scheduledSwitch) return undefined;
    const timer = window.setTimeout(() => setActiveId('essay'), 10000);
    return () => window.clearTimeout(timer);
  }, [scheduledSwitch]);

  useEffect(() => {
    if (sidebarOpen && contextRequested) setOverlay(null);
  }, [sidebarOpen, contextRequested]);

  const selectedModel = models.find((model) => model.id === selection.modelId);
  const modelReady = selectedModel?.status === 'ready';
  let disabledReason: string | null = null;
  if (busy) disabledReason = 'Wait for the current response to finish or stop it before sending.';
  else if (loadingModels) disabledReason = 'Wait for the model list to load.';
  else if (models.length === 0) disabledReason = 'No model is configured yet.';
  else if (!modelReady) disabledReason = 'The selected model is unavailable.';
  else if (draft.trim().length === 0) disabledReason = 'Type a message before sending.';
  const canSend = disabledReason === null;

  function stop(): void {
    clearTimeout(timerRef.current ?? undefined);
    timerRef.current = null;
    setBusy(false);
  }

  function send(): void {
    if (!canSend || busy) return;
    const text = draft.trim();
    const sentId = `sent-${Date.now()}`;
    setDraft('');
    setFailureMessage(null);
    setMessages((current) => [...current, { id: sentId, role: 'learner', text }]);
    setBusy(true);
    timerRef.current = setTimeout(() => {
      setMessages((current) => [
        ...current,
        {
          id: `reply-${Date.now()}`,
          role: 'assistant',
          text: 'Preview response completed without contacting a provider.',
        },
      ]);
      timerRef.current = null;
      setBusy(false);
    }, 600);
  }

  function openContext(): void {
    if (!sidebarOpen) setOverlay('context');
    setContextRequested(true);
  }

  function closeContext(): void {
    setContextRequested(false);
    setOverlay(null);
    if (layout.compact) setSidebarOpen(false);
  }

  function closeSidebarIfCompact(): void {
    if (layout.compact) setSidebarOpen(false);
    setOverlay(null);
  }

  const destinations = [
    {
      id: 'workspace',
      label: 'Session workspace',
      selected: view === 'workspace',
      onPress: () => {
        setView('workspace');
        closeSidebarIfCompact();
      },
    },
    {
      id: 'reading',
      label: 'Reading',
      selected: view === 'reading',
      onPress: () => {
        setView('reading');
        closeSidebarIfCompact();
      },
    },
  ];

  return (
    <ShellFrame
      sidebarOpen={sidebarOpen}
      contextRequested={contextRequested}
      overlay={overlay}
      onCloseSidebar={() => {
        setSidebarOpen(false);
        setOverlay(null);
      }}
      onCloseContext={closeContext}
      sidebar={
        <ShellSidebar
          sessions={sessions}
          activeSessionId={activeId}
          onSelectSession={(id) => {
            setActiveId(id);
            setView('workspace');
            closeSidebarIfCompact();
          }}
          onNewSession={() => {
            setMessages([]);
            setDraft('');
            setView('workspace');
            closeSidebarIfCompact();
          }}
          searchValue={search}
          onSearchChange={setSearch}
          status={sessionsStatus}
          onRetry={() => setSessionsStatus('ready')}
          destinations={destinations}
        />
      }
      context={
        <Stack gap={4} fill>
          <ShellTopBar
            title="Session context"
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((open) => !open)}
            actions={
              <Button variant="quiet" size="sm" onPress={closeContext}>
                Close context
              </Button>
            }
          />
          <Pane padding={4}>
            <Stack gap={3}>
              <Text variant="title">Active session</Text>
              <Inline gap={2}>
                <StatusBadge label="Preview" />
                <StatusBadge label={busy ? 'Busy' : 'Ready'} tone={busy ? 'warning' : 'success'} />
              </Inline>
              <Text muted>
                The context pane stays independently scrollable while the transcript and composer
                keep their own focus, draft and scroll position.
              </Text>
            </Stack>
          </Pane>
        </Stack>
      }
    >
      {view === 'reading' ? (
        <Stack gap={0} fill>
          <ShellTopBar
            title="Reading"
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((open) => !open)}
            actions={
              <Button variant="outline" size="sm" onPress={openContext}>
                Context
              </Button>
            }
          />
          <EmptyState
            title="Reading destination preview"
            message="The reading preferences destination mounts here inside the shared shell frame."
          />
        </Stack>
      ) : (
        <SessionWorkspace
          key={activeId}
          title={activeSession?.title ?? 'New session'}
          messages={messages}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          actions={
            <Button variant="outline" size="sm" onPress={openContext}>
              Context
            </Button>
          }
          modelSelector={
            <ModelSelector
              models={loadingModels ? null : models}
              selection={selection}
              onChange={(next) => shell.selectModel(activeId, next)}
              onConfigure={() => setConfigNotice('Configuration is outside this preview.')}
              busy={busy}
            />
          }
          draft={draft}
          onDraftChange={setDraft}
          onSend={send}
          onStop={stop}
          busy={busy}
          canSend={canSend}
          disabledReason={busy || loadingModels || modelReady ? disabledReason : null}
          failureMessage={failureMessage}
        />
      )}
      {configNotice ? (
        <Pane padding={3} fill={false}>
          <Alert title="Configuration" message={configNotice} />
        </Pane>
      ) : null}
    </ShellFrame>
  );
});

function ShellDemo(props: ShellDemoProps) {
  return (
    <StoryPreview fullscreen viewport>
      <ShellDemoContent {...props} />
    </StoryPreview>
  );
}

const meta = {
  title: 'Examples/Shell',
  component: ShellDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <ShellDemo /> };

export const EmptySession: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialMessages={[]}
      initialSessions={[{ id: 'empty', title: 'Empty session' }]}
    />
  ),
};

export const LongTranscript: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialMessages={LONG_MESSAGES}
    />
  ),
};

export const CatalogLoading: Story = {
  render: () => (
    <ShellDemo initialSidebarOpen={false} initialContextRequested={false} loadingModels />
  ),
};

export const SessionSwitch: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialMessages={[]}
      scheduledSwitch
    />
  ),
};

export const Unconfigured: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialModels={[]}
      initialSelection={{}}
    />
  ),
};

export const UnavailableModel: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialModels={[
        UNAVAILABLE_MODEL,
        READY_MODEL,
        {
          id: 'missing',
          label: 'Offline model',
          status: 'unavailable',
          providerLabel: 'private-provider',
          unavailableReason: 'ECONNREFUSED token=example /home/private',
        },
      ]}
      initialSelection={{ modelId: 'model-off' }}
    />
  ),
};

export const HistoryLoading: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={true}
      initialContextRequested={false}
      initialSessions={[]}
      initialSessionsStatus="loading"
    />
  ),
};

export const HistoryError: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={true}
      initialContextRequested={false}
      initialSessionsStatus="error"
    />
  ),
};

export const BusySession: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={true}
      initialContextRequested={false}
      initialBusy={true}
      initialDraft="Stop keeps my next draft"
    />
  ),
};
