import type { ComposerAttachment } from './composer-attachments';

export type ShellMessageRole = 'learner' | 'assistant' | 'system';

/** Lifecycle of an assistant reply shown in the transcript. */
export type ShellMessageStatus = 'streaming' | 'completed' | 'stopped';

export interface ShellMessage {
  readonly id: string;
  readonly role: ShellMessageRole;
  readonly text: string;
  readonly attachments?: readonly ComposerAttachment[];
  /** Displayable reasoning kept separate from answer text, copy and history. */
  readonly reasoning?: string;
  /** Assistant turn state; absent on settled final-only or loaded history messages. */
  readonly status?: ShellMessageStatus;
}

export interface ShellSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly busy?: boolean;
  /** Optional learning goal used to group history; sessions without one stay in Recent. */
  readonly goal?: string;
}

export type ModelStatus = 'ready' | 'unavailable';

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly providerLabel?: string;
  readonly status: ModelStatus;
  readonly stale?: boolean;
  readonly reasoningLevels?: readonly string[];
  readonly unavailableReason?: string;
  readonly contextWindow?: number;
}

export interface ModelSelection {
  readonly modelId?: string;
  readonly reasoningLevel?: string;
}
