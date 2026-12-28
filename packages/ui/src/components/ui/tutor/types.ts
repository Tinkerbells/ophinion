// New file (not derived from Paseo): shared tutor and program UI contract. Shapes are structurally
// compatible with @ophinion/protocol/llm and @ophinion/protocol/program projections.

import type { StudyNotice, StudyOutcome } from '../study/types';

export type TutorPresentMode = 'explain' | 'question' | 'hint' | 'example' | 'interview';

export type TutorEffect =
  | { readonly kind: 'program'; readonly goal: string }
  | {
      readonly kind: 'present';
      readonly stepId: string;
      readonly revision: number;
      readonly mode: TutorPresentMode;
      readonly text: string;
      readonly example?: string;
      readonly question?: string;
      readonly assisted: boolean;
    }
  | {
      readonly kind: 'assessment';
      readonly stepId: string;
      readonly revision: number;
      readonly outcome: StudyOutcome;
      readonly rationale: string;
      readonly misconception?: string;
      readonly assisted: boolean;
    };

export type TutorProgramStatus =
  'queued' | 'running' | 'ready' | 'failed' | 'cancelled' | 'applied' | 'rejected';

export interface TutorProgram {
  readonly sessionId: string;
  readonly messageId: string;
  readonly generationId: string;
  readonly status: TutorProgramStatus;
  readonly updatedAt: string;
}

export interface TutorProgramConcept {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly topic?: string;
  readonly prerequisites?: readonly string[];
}

export interface TutorProgramDocument {
  readonly schemaVersion?: number;
  readonly program: string;
  readonly concepts: readonly TutorProgramConcept[];
}

export interface TutorProgramFieldChange<T> {
  readonly from: T;
  readonly to: T;
}

export interface TutorProgramConceptDiff {
  readonly id: string;
  readonly status: 'created' | 'updated' | 'unchanged';
  readonly fields?: {
    readonly title?: TutorProgramFieldChange<string>;
    readonly description?: TutorProgramFieldChange<string | null>;
    readonly topic?: TutorProgramFieldChange<string>;
  };
  readonly prerequisites?: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
  };
}

export interface TutorProgramDiff {
  readonly concepts: readonly TutorProgramConceptDiff[];
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly unchanged: readonly string[];
  readonly prerequisitesChanged: readonly string[];
  readonly summary: {
    readonly created: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly prerequisitesChanged: number;
  };
}

export interface TutorProgramDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly path: string;
  readonly conceptId?: string;
}

export interface TutorProgramError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface TutorProgramRecord {
  readonly id: string;
  readonly status: TutorProgramStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly instruction?: string;
  readonly document?: TutorProgramDocument;
  readonly diff?: TutorProgramDiff;
  readonly diagnostics?: readonly TutorProgramDiagnostic[];
  readonly error?: TutorProgramError;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** Latest lifecycle state linked to a committed program offer message. */
export interface TutorProgramReview {
  readonly program: TutorProgram;
  readonly record?: TutorProgramRecord;
  readonly reviewToken?: string;
}

export type TutorProgramState = TutorProgramReview;

export interface TutorAccess {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly reason?: string;
}

export interface TutorActiveStep {
  readonly id: string;
  readonly revision: number;
}

export interface TutorAssessmentConfirmInput {
  readonly messageId: string;
  readonly stepId: string;
  readonly revision: number;
  readonly outcome: StudyOutcome;
}

export interface TutorProgramMessageInput {
  readonly messageId: string;
  readonly generationId: string;
}

export interface TutorProgramReviseInput extends TutorProgramMessageInput {
  readonly instruction: string;
}

export interface TutorProgramApplyInput extends TutorProgramMessageInput {
  readonly reviewToken: string;
}

export interface TutorWorkspaceActions {
  readonly busyMessageId?: string | null;
  readonly disabledReason?: string | null;
  readonly error?: (StudyNotice & { readonly messageId?: string }) | null;
  readonly notice?: (StudyNotice & { readonly messageId?: string }) | null;
  /** Current active step for proposal freshness; omit to skip checking, null marks proposals stale. */
  readonly activeStep?: TutorActiveStep | null;
  readonly onGenerateProgram?: (messageId: string) => void;
  readonly onRetryProgram?: (input: TutorProgramMessageInput) => void;
  readonly onCancelProgram?: (input: TutorProgramMessageInput) => void;
  readonly onRejectProgram?: (input: TutorProgramMessageInput) => void;
  readonly onReviseProgram?: (input: TutorProgramReviseInput) => void;
  readonly onApplyProgram?: (input: TutorProgramApplyInput) => void;
  readonly onStartLearning?: () => void;
  readonly onCheckLevel?: () => void;
  readonly onOpenGraph?: () => void;
  readonly onConfirmAssessment?: (input: TutorAssessmentConfirmInput) => void;
  readonly onDismissEffect?: (messageId: string, effect: TutorEffect) => void;
}

export interface ComposerTutorProps {
  readonly access: TutorAccess | null;
  readonly loading?: boolean;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onConfigure?: () => void;
  readonly onRetry?: () => void;
}

export interface TutorAccessControlProps {
  readonly access: TutorAccess | null;
  readonly modelLabel?: string;
  readonly loading?: boolean;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onChange: (enabled: boolean) => void;
  readonly onRetry?: () => void;
  readonly testID?: string;
}

export interface TutorPresentCardProps {
  readonly effect: Extract<TutorEffect, { readonly kind: 'present' }>;
  /** An embedded learning document already carries the presentation body and question. */
  readonly hideBody?: boolean;
}

export interface TutorAssessmentCardProps {
  readonly messageId: string;
  readonly effect: Extract<TutorEffect, { readonly kind: 'assessment' }>;
  readonly activeStep?: TutorActiveStep | null;
  readonly busy?: boolean;
  readonly disabledReason?: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onConfirm?: (input: TutorAssessmentConfirmInput) => void;
  readonly onDismiss?: () => void;
}

export interface TutorProgramCardProps {
  readonly messageId: string;
  readonly goal: string;
  readonly state?: TutorProgramReview | null;
  readonly busy?: boolean;
  readonly disabledReason?: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  readonly onGenerate?: (messageId: string) => void;
  readonly onRetry?: (input: TutorProgramMessageInput) => void;
  readonly staleProgram?: boolean;
  readonly onCancel?: (input: TutorProgramMessageInput) => void;
  readonly onReject?: (input: TutorProgramMessageInput) => void;
  readonly onRevise?: (input: TutorProgramReviseInput) => void;
  readonly onApply?: (input: TutorProgramApplyInput) => void;
  readonly onStartLearning?: () => void;
  readonly onCheckLevel?: () => void;
  readonly onOpenGraph?: () => void;
  readonly onDismiss?: () => void;
}
