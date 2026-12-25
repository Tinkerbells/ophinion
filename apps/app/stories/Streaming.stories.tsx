// New file (not derived from Paseo or T3 Code): StoryLite preview of streaming replies and
// collapsible reasoning with deterministic local controls and no provider calls.

import { useState } from 'react';
import { observer } from 'mobx-react-lite';
import type { StoryLiteMeta, StoryLiteStoryDefinition } from '@storylite/storylite';
import {
  Button,
  Inline,
  Pane,
  SessionWorkspace,
  ShellFrame,
  Stack,
  Text,
  type ComposerAttachment,
  type ModelOption,
  type ModelSelection,
  type ShellMessage,
  type ShellSessionSummary,
} from '@ophinion/ui';
import { ShellModel } from '../src/shell/model';
import {
  WORKSPACE_PROVIDER_REASON,
  WorkspaceSendError,
  type WorkspaceReply,
  type WorkspaceSession,
  type WorkspaceSource,
  type WorkspaceTurnObserver,
  type WorkspaceTurnUpdate,
} from '../src/shell/workspace-source';
import { StoryPreview } from './StoryPreview';

const STREAM_MODEL: ModelOption = {
  id: 'preview-stream-model',
  label: 'Streaming model',
  providerLabel: 'Local preview',
  status: 'ready',
};

const INITIAL_PROMPT = 'Explain how a streamed reply arrives.';
const FIRST_REASONING = 'Compare the received prefix with the answer before deciding what to show.';
const FIRST_TEXT = 'First arrived chunk.';
const BURST_PIECES = [
  ' The burst',
  ' grows in measured pieces',
  ' while only arrived characters paint.',
];
const FINAL_ANSWER =
  'Final streamed answer. The authoritative terminal result replaces any partial text.';
const LONG_REPLY =
  'A long streamed reply exercises pacing and layout without invented text. '.repeat(320);

const LONG_HISTORY: readonly ShellMessage[] = Array.from({ length: 24 }, (_, index) => ({
  id: `stream-history-${index}`,
  role: index % 2 === 0 ? ('learner' as const) : ('assistant' as const),
  text: `History line ${index + 1}. This settled turn keeps its identity while a live reply streams below.`,
}));

function initialUpdate(): WorkspaceTurnUpdate {
  return { attempt: 1, segment: 1, seq: 0, text: '', reasoning: '', truncated: false };
}

/** Deterministic fake stream: every emitted snapshot is explicit and controllable from the story. */
class PreviewStreamingSource implements WorkspaceSource {
  private readonly initialMessages: readonly ShellMessage[];
  private observer: WorkspaceTurnObserver | null = null;
  private resolveReply: ((reply: WorkspaceReply | void) => void) | null = null;
  private rejectReply: ((error: unknown) => void) | null = null;
  private state: WorkspaceTurnUpdate = initialUpdate();

  constructor(initialMessages: readonly ShellMessage[] = []) {
    this.initialMessages = initialMessages;
  }

  listSessions(): Promise<readonly ShellSessionSummary[]> {
    return Promise.resolve([]);
  }

  loadSession(id: string): Promise<WorkspaceSession> {
    return Promise.resolve({ id, title: 'Streaming reply', messages: this.initialMessages });
  }

  sendMessage(
    _id: string,
    _text: string,
    _selection: ModelSelection,
    signal: AbortSignal,
    _attachments?: readonly ComposerAttachment[],
    _history?: readonly ShellMessage[],
    observer?: WorkspaceTurnObserver,
  ): Promise<WorkspaceReply | void> {
    this.observer = observer ?? null;
    this.state = initialUpdate();
    return new Promise<WorkspaceReply | void>((resolve, reject) => {
      this.resolveReply = resolve;
      this.rejectReply = reject;
      signal.addEventListener(
        'abort',
        () => {
          this.observer = null;
          this.resolveReply = null;
          this.rejectReply = null;
          reject(new Error('Preview turn stopped.'));
        },
        { once: true },
      );
    });
  }

  emitReasoning(): void {
    this.emit({ reasoning: this.state.reasoning + FIRST_REASONING });
  }

  emitFirstText(): void {
    this.emit({ text: this.state.text + FIRST_TEXT });
  }

  emitBurst(): void {
    for (const piece of BURST_PIECES) {
      this.emit({ text: this.state.text + piece });
    }
  }

  emitLongBurst(): void {
    this.emit({ text: this.state.text + LONG_REPLY });
  }

  complete(): void {
    const observer = this.observer;
    const resolve = this.resolveReply;
    this.state = { ...this.state, text: FINAL_ANSWER, truncated: false };
    this.observer = null;
    this.resolveReply = null;
    this.rejectReply = null;
    observer?.onComplete?.({ ...this.state });
    resolve?.({ text: FINAL_ANSWER });
  }

  fail(): void {
    const reject = this.rejectReply;
    this.observer = null;
    this.resolveReply = null;
    this.rejectReply = null;
    reject?.(new WorkspaceSendError('provider', WORKSPACE_PROVIDER_REASON));
  }

  private emit(patch: Partial<Pick<WorkspaceTurnUpdate, 'text' | 'reasoning'>>): void {
    if (this.observer === null) return;
    this.state = {
      ...this.state,
      ...patch,
      seq: this.state.seq + 1,
    };
    this.observer.onUpdate({ ...this.state });
  }
}

interface StreamingDemoProps {
  readonly appearance?: 'light' | 'dark' | 'paper' | 'system';
  readonly initialMessages?: readonly ShellMessage[];
  readonly initialDraft?: string;
}

const StreamingDemoContent = observer(function StreamingDemoContent({
  initialMessages = [],
  initialDraft = INITIAL_PROMPT,
}: StreamingDemoProps) {
  const [demo] = useState(() => {
    const source = new PreviewStreamingSource(initialMessages);
    const model = new ShellModel(source);
    model.updateModelCatalog([STREAM_MODEL]);
    const sessionId = model.newSession();
    model.setDraft(sessionId, initialDraft);
    if (initialMessages.length > 0) void model.loadSession(sessionId);
    return { model, source, sessionId };
  });
  const { model, source, sessionId } = demo;
  const messages = model.messagesFor(sessionId);
  const pendingMessage = model.pendingMessageFor(sessionId);
  const streamingMessage = model.streamingMessageFor(sessionId);
  for (const message of messages) {
    if (message.reasoning !== undefined) model.isReasoningExpanded(message.id);
  }
  if (streamingMessage?.reasoning !== undefined) {
    model.isReasoningExpanded(streamingMessage.id);
  }
  const busy = model.isBusy(sessionId);

  return (
    <ShellFrame
      sidebarOpen={false}
      contextRequested={false}
      sidebar={null}
      onCloseSidebar={() => undefined}
      onCloseContext={() => undefined}
    >
      <Stack gap={0} fill>
        <Pane padding={2} fill={false}>
          <Stack gap={2}>
            <Inline gap={2}>
              <Button
                size="sm"
                variant="outline"
                disabled={!busy}
                onPress={() => source.emitReasoning()}
              >
                Emit reasoning
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!busy}
                onPress={() => source.emitFirstText()}
              >
                Emit first text
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!busy}
                onPress={() => source.emitBurst()}
              >
                Emit burst
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!busy}
                onPress={() => source.emitLongBurst()}
              >
                Emit long burst
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!busy}
                onPress={() => source.complete()}
              >
                Complete reply
              </Button>
              <Button size="sm" variant="outline" disabled={!busy} onPress={() => source.fail()}>
                Fail reply
              </Button>
            </Inline>
            <Text variant="caption" muted>
              Preview controls only. Streamed text comes only from the snapshots emitted here.
            </Text>
          </Stack>
        </Pane>
        <SessionWorkspace
          title="Streaming reply"
          messages={messages}
          pendingMessage={pendingMessage}
          streamingMessage={streamingMessage}
          isReasoningExpanded={(messageId) => model.isReasoningExpanded(messageId)}
          onToggleReasoningExpanded={model.toggleReasoningExpanded}
          sidebarOpen={false}
          onToggleSidebar={() => undefined}
          draft={model.draftFor(sessionId)}
          onDraftChange={(value) => model.setDraft(sessionId, value)}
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
      </Stack>
    </ShellFrame>
  );
});

function StreamingDemo({ appearance = 'light', ...props }: StreamingDemoProps) {
  return (
    <StoryPreview appearance={appearance} fullscreen>
      <StreamingDemoContent {...props} />
    </StoryPreview>
  );
}

const meta = {
  title: 'Examples/Streaming',
  component: StreamingDemo,
  parameters: { renderer: 'react' },
} satisfies StoryLiteMeta;

export default meta;

type Story = StoryLiteStoryDefinition;

export const Default: Story = { render: () => <StreamingDemo /> };

export const StreamingReply: Story = {
  render: () => <StreamingDemo appearance="system" />,
};

export const LongHistory: Story = {
  render: () => (
    <StreamingDemo
      appearance="system"
      initialMessages={LONG_HISTORY}
      initialDraft="Stream after scrolling through history."
    />
  ),
};
