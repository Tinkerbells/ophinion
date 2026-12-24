export type ShellMessageRole = 'learner' | 'assistant' | 'system';

export interface ShellMessage {
  readonly id: string;
  readonly role: ShellMessageRole;
  readonly text: string;
}

export interface ShellSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly busy?: boolean;
}

export type ModelStatus = 'ready' | 'unavailable';

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly providerLabel?: string;
  readonly status: ModelStatus;
  readonly reasoningLevels?: readonly string[];
  readonly unavailableReason?: string;
}

export interface ModelSelection {
  readonly modelId?: string;
  readonly reasoningLevel?: string;
}
