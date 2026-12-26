import { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import PanelRight from 'lucide-react-native/icons/panel-right';
import { metrics } from '@ophinion/ui/tokens';
import { ShellModel } from '../src/shell/model';
import type { WorkspaceSession, WorkspaceSource } from '../src/shell/workspace-source';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  Alert,
  Button,
  EmptyState,
  IconButton,
  Inline,
  ModelSelector,
  Pane,
  resolveShellLayout,
  SessionWorkspace,
  ShellFrame,
  ShellSidebar,
  ShellTopBar,
  Stack,
  StatusBadge,
  Text,
  useLayout,
  useTheme,
  type Appearance,
  type ComposerAttachment,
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
  readonly initialSessionsStatus?: 'ready' | 'loading' | 'error';
  readonly savedHistory?: boolean;
  readonly loadingModels?: boolean;
  readonly scheduledSwitch?: boolean;
}

const READY_MODEL: ModelOption = {
  id: 'model-a',
  label: 'Tutor model',
  providerLabel: 'Local preview',
  status: 'ready',
  reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  contextWindow: 128000,
};

const SECOND_MODEL: ModelOption = {
  id: 'model-b',
  label: 'Writing coach',
  providerLabel: 'Local preview',
  status: 'ready',
  reasoningLevels: ['medium', 'high'],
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

function previewSendBlock(
  busy: boolean,
  loading: boolean,
  models: readonly ModelOption[],
  ready: boolean,
  draft: string,
) {
  if (busy) return 'Wait for the current response to finish or stop it before sending.';
  if (loading) return 'Wait for the model list to load.';
  if (models.length === 0) return 'No model is configured yet.';
  if (!ready) return 'The selected model is unavailable.';
  return draft.trim() ? null : 'Type a message before sending.';
}

const LOCAL_SESSION = { id: 'local', title: 'Unsent notes' };
const SAVED_HISTORY = [...DEFAULT_SESSIONS, LOCAL_SESSION];
const ARCHIVE = { id: 'archive', title: 'Number theory' };
const RESTORED_MESSAGES: readonly ShellMessage[] = [
  { id: 'earliest-question', role: 'learner', text: 'Which skill should I review?' },
  { id: 'earliest-answer', role: 'assistant', text: 'Start with factoring quadratic expressions.' },
  { id: 'saved-question', role: 'learner', text: 'Can we review factoring?' },
  {
    id: 'saved-answer',
    role: 'assistant',
    text: 'Start with the common factor.',
    status: 'stopped',
  },
];

function isPreviewSaved(id: string) {
  return id === ARCHIVE.id || DEFAULT_SESSIONS.some((session) => session.id === id);
}

// Fail the first request so the same story exercises retry, loading, and exhaustion.
function useHistoryPage() {
  const [state, setState] = useState<'idle' | 'loading' | 'failed' | 'done'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return {
    hasOlder: state !== 'done',
    loading: state === 'loading',
    error: state === 'failed' ? 'Check the connection and try again.' : null,
    load(append: () => void) {
      if (state === 'loading' || state === 'done') return;
      setState('loading');
      timer.current = window.setTimeout(() => {
        if (state === 'idle') {
          setState('failed');
          return;
        }
        append();
        setState('done');
      }, 400);
    },
  };
}

function usePreviewHistory(
  enabled: boolean,
  activeId: string,
  appendSession: () => void,
  prependMessages: () => void,
) {
  const sessionPage = useHistoryPage();
  const messagePage = useHistoryPage();
  if (!enabled) return {};
  return {
    sidebar: {
      isSavedSession: isPreviewSaved,
      hasOlderSessions: sessionPage.hasOlder,
      loadingOlderSessions: sessionPage.loading,
      olderSessionsError: sessionPage.error,
      onLoadOlderSessions: () => sessionPage.load(appendSession),
    },
    workspace:
      activeId === 'algebra'
        ? {
            hasOlderMessages: messagePage.hasOlder,
            loadingOlderMessages: messagePage.loading,
            olderMessagesError: messagePage.error,
            onLoadOlderMessages: () => messagePage.load(prependMessages),
          }
        : undefined,
  };
}

const ShellDemoContent = observer(function ShellDemoContent({
  initialSidebarOpen,
  initialContextRequested,
  initialSessions = DEFAULT_SESSIONS,
  initialMessages = DEFAULT_MESSAGES,
  initialDraft = '',
  initialBusy = false,
  initialModels = [READY_MODEL, SECOND_MODEL, UNAVAILABLE_MODEL],
  initialSelection = { modelId: 'model-a', reasoningLevel: 'medium' },
  initialSessionsStatus = 'ready',
  savedHistory = false,
  loadingModels = false,
  scheduledSwitch = false,
}: ShellDemoProps) {
  const layout = useLayout();
  const colors = useTheme();
  // Manager zoom changes the preview viewport. Only explicit choices should open a drawer.
  const embedded = window !== window.parent;
  const [sidebarChoice, setSidebarOpen] = useState(
    initialSidebarOpen ?? (embedded ? undefined : !layout.compact),
  );
  const sidebarOpen = sidebarChoice ?? !layout.compact;
  const contextFits =
    resolveShellLayout({ width: layout.width, sidebarOpen, contextRequested: true }).context ===
    'docked';
  const [contextChoice, setContextRequested] = useState(
    initialContextRequested ?? (embedded ? undefined : contextFits),
  );
  const contextRequested = contextChoice ?? contextFits;
  const [overlay, setOverlay] = useState<ShellOverlay>(null);
  const [search, setSearch] = useState('');
  const [sessions, setSessions] = useState(initialSessions);
  const [sessionsStatus, setSessionsStatus] = useState(initialSessionsStatus);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [shell] = useState(() => {
    const model = new ShellModel();
    model.updateModelCatalog(initialModels);
    const first = initialSessions[0]?.id ?? '';
    model.setDraft(first, initialDraft);
    model.selectModel(first, initialSelection);
    return model;
  });
  const [activeId, setActiveId] = useState(initialSessions[0]?.id ?? '');
  const [threads, setThreads] = useState<Record<string, readonly ShellMessage[]>>(() => ({
    [initialSessions[0]?.id ?? '']: initialMessages,
  }));
  const history = usePreviewHistory(
    savedHistory,
    activeId,
    () => setSessions((rows) => [...rows, ARCHIVE]),
    () =>
      setThreads((current) => ({
        ...current,
        algebra: [...RESTORED_MESSAGES, ...(current.algebra ?? [])],
      })),
  );
  const messages = threads[activeId] ?? [];
  function appendMessage(message: ShellMessage) {
    setThreads((current) => ({ ...current, [activeId]: [...(current[activeId] ?? []), message] }));
  }
  const draft = shell.draftFor(activeId);
  const attachments = shell.attachmentsFor(activeId);
  const setDraft = (value: string) => shell.setDraft(activeId, value);
  const [responding, setResponding] = useState<Record<string, boolean>>(() => ({
    [activeId]: initialBusy,
  }));
  const busy = responding[activeId] ?? false;
  function setBusy(value: boolean) {
    setResponding((current) => ({ ...current, [activeId]: value }));
  }
  const models = shell.modelCatalog;
  const selection = shell.modelSelectionFor(activeId);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [view, setView] = useState<'workspace' | 'reading'>('workspace');
  const timers = useRef(new Map<string, number>());
  const activeSession = sessions.find((session) => session.id === activeId);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((timer) => window.clearTimeout(timer));
  }, []);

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
  const disabledReason = previewSendBlock(busy, loadingModels, models, modelReady, draft);
  const canSend = disabledReason === null;

  function stop(): void {
    window.clearTimeout(timers.current.get(activeId));
    timers.current.delete(activeId);
    setBusy(false);
  }

  function send(): void {
    if (!canSend || busy) return;
    const text = draft.trim();
    const sentId = `sent-${Date.now()}`;
    setDraft('');
    appendMessage({ id: sentId, role: 'learner', text, attachments });
    shell.setAttachments(activeId, []);
    setBusy(true);
    const timer = window.setTimeout(() => {
      appendMessage({
        id: `reply-${Date.now()}`,
        role: 'assistant',
        text: 'Preview response completed without contacting a provider.',
      });
      timers.current.delete(activeId);
      setBusy(false);
    }, 600);
    timers.current.set(activeId, timer);
  }

  function createThread(messageId?: string) {
    const id = shell.newSession();
    const title = messageId ? `Branch of ${activeSession?.title}` : 'New session';
    if (messageId) {
      const end = messages.findIndex((message) => message.id === messageId);
      setThreads((current) => ({ ...current, [id]: messages.slice(0, end + 1) }));
      shell.selectModel(id, selection);
    }
    setSessions((current) => [{ id, title }, ...current]);
    setActiveId(id);
    setView('workspace');
    closeSidebarIfCompact();
  }

  function finishRemoteTurn() {
    setSessions((current) => [
      { id: 'cells', title: 'Cell respiration', busy: false },
      ...current.filter(({ id }) => id !== 'cells'),
    ]);
  }

  async function deleteSession(id: string) {
    if (!deleteError) {
      setDeleteError('The session could not be deleted. Try again.');
      return false;
    }
    setDeleteError(null);
    setSessions((current) => current.filter((row) => row.id !== id));
    if (activeId === id) setActiveId('');
    return true;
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
          onNewSession={() => createThread()}
          searchValue={search}
          onSearchChange={setSearch}
          status={sessionsStatus}
          onRetry={() => setSessionsStatus('ready')}
          {...history.sidebar}
          onDeleteSession={deleteSession}
          deleteError={deleteError}
          destinations={destinations}
        />
      }
      context={
        <Stack gap={4} fill>
          <ShellTopBar
            title="Session context"
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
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
            onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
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
          {...history.workspace}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
          actions={
            savedHistory ? (
              <Button
                variant="quiet"
                size="sm"
                disabled={!sessions.some((row) => row.id === 'cells' && row.busy)}
                onPress={finishRemoteTurn}
              >
                Finish turn
              </Button>
            ) : (
              <IconButton
                label="Context"
                icon={<PanelRight size={metrics.iconSize.md} color={colors.foregroundMuted} />}
                onPress={openContext}
              />
            )
          }
          modelSelector={
            <ModelSelector
              models={loadingModels ? null : models}
              selection={selection}
              contextUsedTokens={
                activeId === 'algebra' && selection.modelId === READY_MODEL.id ? 32000 : undefined
              }
              onChange={(next) => shell.selectModel(activeId, next)}
              onConfigure={() => setConfigNotice('Configuration is outside this preview.')}
              busy={busy}
            />
          }
          draft={draft}
          onDraftChange={setDraft}
          attachments={attachments}
          onAttachmentsChange={(items) => shell.setAttachments(activeId, items)}
          onSend={send}
          onForkMessage={createThread}
          onStop={stop}
          busy={busy}
          canSend={canSend}
          disabledReason={busy || loadingModels || modelReady ? disabledReason : null}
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

function ShellDemo({ appearance, ...props }: ShellDemoProps & { appearance?: Appearance }) {
  return (
    <StoryPreview appearance={appearance ?? 'system'} fullscreen>
      <ShellDemoContent {...props} />
    </StoryPreview>
  );
}

const VERTEX_NOTES: ComposerAttachment = {
  id: 'preview-vertex-notes',
  name: 'vertex-notes.txt',
  uri: 'file:///preview/vertex-notes.txt',
  mimeType: 'text/plain',
  size: 420,
};

const VERTEX_EXTRA_NOTES: ComposerAttachment = {
  id: 'preview-vertex-extra-notes',
  name: 'vertex-extra.txt',
  uri: 'file:///preview/vertex-extra.txt',
  mimeType: 'text/plain',
  size: 360,
};

const FIRST_NOTES: ComposerAttachment = {
  id: 'preview-first-notes',
  name: 'first-notes.txt',
  uri: 'file:///preview/first-notes.txt',
  mimeType: 'text/plain',
  size: 510,
};

const NEXT_NOTES: ComposerAttachment = {
  id: 'preview-next-notes',
  name: 'next-notes.txt',
  uri: 'file:///preview/next-notes.txt',
  mimeType: 'text/plain',
  size: 380,
};

class PreviewFailureSource implements WorkspaceSource {
  private failuresRemaining: number;
  private sequence = 0;
  private readonly onSent: (message: ShellMessage) => void;
  private readonly onFailed?: () => void;

  constructor(failures: number, onSent: (message: ShellMessage) => void, onFailed?: () => void) {
    this.failuresRemaining = failures;
    this.onSent = onSent;
    this.onFailed = onFailed;
  }

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    return Promise.resolve({ id, title: 'Failure preview', messages: [] });
  }

  sendMessage(
    _id: string,
    text: string,
    _selection: ModelSelection,
    _signal: AbortSignal,
    attachments?: readonly ComposerAttachment[],
  ): Promise<void> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      this.onFailed?.();
      return Promise.reject(new Error('Preview send failed.'));
    }
    this.sequence += 1;
    this.onSent({
      id: `preview-sent-${this.sequence}`,
      role: 'learner',
      text,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    });
    return Promise.resolve();
  }
}

interface FailureDemoProps {
  readonly mode: 'restored' | 'previous';
  readonly initialDraft: string;
  readonly initialAttachments: readonly ComposerAttachment[];
  readonly nextDraft?: string;
  readonly nextAttachments?: readonly ComposerAttachment[];
  readonly failCount?: number;
  readonly autoSend?: boolean;
  readonly unavailableAfterFailure?: boolean;
}

const FailureDemoContent = observer(function FailureDemoContent({
  mode,
  initialDraft,
  initialAttachments,
  nextDraft = '',
  nextAttachments = [],
  failCount = 1,
  autoSend = true,
  unavailableAfterFailure = false,
}: FailureDemoProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [messages, setMessages] = useState<readonly ShellMessage[]>([]);
  const [demo] = useState(() => {
    let created: ShellModel | null = null;
    const source = new PreviewFailureSource(
      failCount,
      (message) => setMessages((current) => [...current, message]),
      () => {
        if (!unavailableAfterFailure || created === null) return;
        created.updateModelCatalog([
          { ...READY_MODEL, status: 'unavailable', unavailableReason: 'unreachable' },
        ]);
      },
    );
    const model = new ShellModel(source);
    created = model;
    model.updateModelCatalog([READY_MODEL, SECOND_MODEL]);
    const sessionId = model.newSession();
    model.selectModel(sessionId, { modelId: READY_MODEL.id, reasoningLevel: 'medium' });
    model.setDraft(sessionId, initialDraft);
    model.setAttachments(sessionId, initialAttachments);
    if (autoSend) {
      const pending = model.send();
      if (mode === 'previous') {
        model.setDraft(sessionId, nextDraft);
        model.setAttachments(sessionId, nextAttachments);
      }
      void pending.catch(() => undefined);
    }
    return { model, sessionId };
  });
  const { model, sessionId } = demo;
  const busy = model.isBusy(sessionId);

  return (
    <ShellFrame
      sidebarOpen={sidebarOpen}
      contextRequested={false}
      sidebar={
        <ShellSidebar
          sessions={model.sessions}
          activeSessionId={sessionId}
          onSelectSession={() => undefined}
          onNewSession={() => undefined}
          searchValue=""
          onSearchChange={() => undefined}
        />
      }
      onCloseSidebar={() => setSidebarOpen(false)}
      onCloseContext={() => undefined}
    >
      <SessionWorkspace
        title="Failure preview"
        messages={messages}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        modelSelector={
          <ModelSelector
            models={model.modelCatalog}
            selection={model.modelSelectionFor(sessionId)}
            onChange={(next) => model.selectModel(sessionId, next)}
            busy={busy}
          />
        }
        draft={model.draftFor(sessionId)}
        onDraftChange={(value) => model.setDraft(sessionId, value)}
        attachments={model.attachmentsFor(sessionId)}
        onAttachmentsChange={(items) => model.setAttachments(sessionId, items)}
        onSend={() => void model.send()}
        onStop={() => model.stop(sessionId)}
        onRetrySend={() => void model.retry(sessionId)}
        retryTarget={model.retryTargetFor(sessionId) ?? undefined}
        retryDisabledReason={model.retryDisabledReasonFor(sessionId) ?? undefined}
        busy={busy}
        canSend={model.canSend}
        disabledReason={model.usableModel ? model.sendDisabledReason : null}
        failureMessage={model.activeSendError}
      />
    </ShellFrame>
  );
});

function FailureDemo({
  appearance = 'light',
  ...props
}: FailureDemoProps & { readonly appearance?: Appearance }) {
  return (
    <StoryPreview appearance={appearance} fullscreen>
      <FailureDemoContent {...props} />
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

export const Conversation: Story = {
  render: () => <ShellDemo appearance="system" initialContextRequested={false} />,
};

const ASTRA_MODEL = {
  ...READY_MODEL,
  label: 'GPT-6.3 Astra',
  providerLabel: 'CLIProxyAPI pool',
  reasoningLevels: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export const Reasoning: Story = {
  render: () => (
    <ShellDemo
      initialModels={[ASTRA_MODEL]}
      initialSidebarOpen={false}
      initialContextRequested={false}
    />
  ),
};

export const Responding: Story = {
  render: () => (
    <ShellDemo
      appearance="system"
      initialContextRequested={false}
      initialSidebarOpen={false}
      initialBusy
      initialModels={[ASTRA_MODEL]}
    />
  ),
};

export const LongDraft: Story = {
  render: () => (
    <ShellDemo
      appearance="dark"
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialDraft={
        'I understand the vertex form, but I keep getting stuck here:\n' +
        '1. How do I choose the term to add?\n' +
        '2. Why do I need to subtract it again?\n' +
        '3. How do I handle a negative leading coefficient?\n\n' +
        'Can we work through both examples?\n' +
        'y = 2x² + 8x + 3\ny = −3x² + 6x − 1\n\n' +
        'Let me try each step before you show the answer.'
      }
    />
  ),
};

export const RestoredFailure: Story = {
  render: () => (
    <FailureDemo
      mode="restored"
      initialDraft="How do I find the vertex?"
      initialAttachments={[VERTEX_NOTES]}
    />
  ),
};

export const MultiAttachmentFailure: Story = {
  render: () => (
    <FailureDemo
      mode="restored"
      initialDraft="How do I find the vertex?"
      initialAttachments={[VERTEX_NOTES, VERTEX_EXTRA_NOTES]}
    />
  ),
};

export const PreviousFailure: Story = {
  render: () => (
    <FailureDemo
      mode="previous"
      initialDraft="First question"
      initialAttachments={[FIRST_NOTES]}
      nextDraft="Next draft"
      nextAttachments={[NEXT_NOTES]}
    />
  ),
};

export const IdenticalFailure: Story = {
  render: () => (
    <FailureDemo
      mode="previous"
      initialDraft="First question"
      initialAttachments={[FIRST_NOTES]}
      nextDraft="First question"
      nextAttachments={[FIRST_NOTES]}
    />
  ),
};

export const AttachmentOnlyFailure: Story = {
  render: () => (
    <FailureDemo
      mode="previous"
      initialDraft="First question"
      initialAttachments={[FIRST_NOTES]}
      nextDraft=""
      nextAttachments={[NEXT_NOTES]}
    />
  ),
};

export const PickerFailure: Story = {
  render: () => (
    <FailureDemo
      mode="restored"
      initialDraft="How do I find the vertex?"
      initialAttachments={[]}
      autoSend={false}
    />
  ),
};

export const UnavailableRetryFailure: Story = {
  render: () => (
    <FailureDemo
      mode="restored"
      initialDraft="How do I find the vertex?"
      initialAttachments={[VERTEX_NOTES]}
      unavailableAfterFailure
    />
  ),
};

export const RepeatedFailure: Story = {
  render: () => (
    <FailureDemo mode="restored" initialDraft="Try twice" initialAttachments={[]} failCount={2} />
  ),
};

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

const MULTI_PROVIDER_MODELS: readonly ModelOption[] = [
  {
    id: 'omp/model-a',
    label: 'Model A',
    providerLabel: 'Local OMP',
    status: 'ready',
    reasoningLevels: ['low', 'high'],
  },
  {
    id: 'omp/model-b',
    label: 'Model B',
    providerLabel: 'Local OMP',
    status: 'ready',
  },
  {
    id: 'api/remote-model',
    label: 'Remote model',
    providerLabel: 'Remote API',
    status: 'ready',
  },
  {
    id: 'api/offline-model',
    label: 'Offline model',
    providerLabel: 'Remote API',
    status: 'unavailable',
    unavailableReason: 'unreachable',
    stale: true,
  },
];

export const ProviderPicker: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialModels={MULTI_PROVIDER_MODELS}
      initialSelection={{ modelId: 'omp/model-a' }}
    />
  ),
};

export const UnavailableSelection: Story = {
  render: () => (
    <ShellDemo
      initialSidebarOpen={false}
      initialContextRequested={false}
      initialModels={[READY_MODEL, SECOND_MODEL]}
      initialSelection={{ modelId: 'missing-model' }}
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

export const SavedHistory: Story = {
  render: () => (
    <ShellDemo
      savedHistory
      initialSessions={SAVED_HISTORY}
      initialMessages={LONG_MESSAGES}
      initialContextRequested={false}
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
      savedHistory
      initialSessions={SAVED_HISTORY}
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
