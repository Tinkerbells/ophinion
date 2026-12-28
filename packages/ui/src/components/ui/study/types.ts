// New file (not derived from Paseo): chat-first study UI contract shared by the shell and study
// components. Shapes are structurally compatible with `@ophinion/protocol/llm` StudyStep, so the
// app can pass protocol projections without mapping.

import type { ReactNode } from 'react';
import type { LearningDocument } from '@ophinion/protocol/llm';
import type { ExerciseActivity, ExerciseRating } from '@ophinion/protocol/llm';

export type StudyMode = 'recall' | 'diagnostic';

export type StudyReason = 'new' | 'review' | 'relearn' | 'diagnostic';

export type StudyPhase =
  'explaining' | 'awaiting_answer' | 'discussing' | 'awaiting_assessment' | 'completed' | 'skipped';

export type StudyOutcome = 'correct' | 'partial' | 'incorrect';

export type StudyEmptyReason = 'no_concepts' | 'nothing_due' | 'no_reviews' | 'exhausted';

export type StudyStartAction = 'learn' | 'next' | 'review' | 'placement';

export type StudyMastery = 'unseen' | 'learning' | 'reviewing' | 'mastered';

/**
 * One exercise move without the owning session, operation, step and revision context. Each kind
 * keeps its own fields (distributive omission of `sessionId`, `operationId`, `stepId`, `revision`
 * from `ExerciseMove`).
 */
export type ExerciseCommand =
  | { kind: 'respond'; answer: string; selection?: string[] }
  | { kind: 'navigate'; index: number }
  | { kind: 'revise'; part: number }
  | { kind: 'finishTest'; acceptGaps?: boolean }
  | { kind: 'rate'; outcome: ExerciseRating }
  | {
      kind:
        | 'guide'
        | 'independent'
        | 'hint'
        | 'reveal'
        | 'dispute'
        | 'cancel'
        | 'review'
        | 'dismiss'
        | 'transfer'
        | 'retry';
    };

/** Active exercise controls supplied only for the matching live step revision. */
export interface ExerciseControls {
  readonly stepId: string;
  readonly revision: number;
  readonly busy: boolean;
  readonly widgets: readonly string[];
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onMove: (move: ExerciseCommand) => void;
}

/** One resumable learning card pinned to a session. */
export interface StudyStep {
  readonly id: string;
  readonly sessionId: string;
  readonly conceptId: string;
  readonly conceptVersion: string;
  readonly title: string;
  readonly topic: string;
  readonly prompt: string;
  readonly tutorRequest?: {
    readonly messageId: string;
    readonly callId: string;
    readonly modelId: string;
    readonly document?: LearningDocument;
  };
  readonly mode: StudyMode;
  readonly reason: StudyReason;
  readonly phase: StudyPhase;
  readonly revision: number;
  readonly answer?: string;
  /** Ordered opaque option IDs for a structured response; daemon derives `answer`. */
  readonly selection?: readonly string[];
  readonly revealed: boolean;
  /** Present only after `revealed` is true; omitted identifies a missing reference. */
  readonly reference?: string;
  readonly outcome?: StudyOutcome;
  readonly syncId?: number;
  readonly readOnly?: boolean;
  /** Interactive exercise container; mutually exclusive with `tutorRequest`. */
  readonly exercise?: ExerciseActivity;
}

/** Window-local structured interaction state supplied by the shell for the active step. */
export interface LearningInteraction {
  readonly stepId: string;
  readonly revision: number;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onHint: () => void;
  readonly widgets: readonly string[];
  readonly disabled: boolean;
}

export interface StudyNotice {
  readonly title: string;
  readonly message: string;
}

export interface StudyStepCardProps {
  readonly step: StudyStep;
  /** The originating assistant presentation already contains this question. */
  readonly embedded?: boolean;
  /** Hide manual self-assessment while a fresh tutor suggestion owns confirmation. */
  readonly hideAssessment?: boolean;
  /** Show action controls; defaults to true. Non-interactive cards render the committed snapshot. */
  readonly interactive?: boolean;
  /** Moves keyboard/accessibility focus to the card heading when it mounts or becomes active. */
  readonly focusHeading?: boolean;
  readonly busy?: boolean;
  readonly disabledReason?: string | null;
  readonly error?: StudyNotice | null;
  readonly notice?: StudyNotice | null;
  /** Active structured interaction; stale or historical steps render saved values only. */
  readonly learning?: LearningInteraction;
  /** Active exercise controls; stale, historical and non-matching cards ignore them. */
  readonly exercise?: ExerciseControls;
  readonly onBegin?: (stepId: string) => void;
  readonly onReveal?: (stepId: string) => void;
  readonly onSkip?: (stepId: string) => void;
  readonly onConfirm?: (stepId: string, outcome: StudyOutcome) => void;
  readonly onContinue?: (stepId: string) => void;
  readonly onFinish?: (stepId: string) => void;
}

export interface StudyWorkspaceActions {
  /** Only this study card shows controls. Omit for every non-read-only card; null for none. */
  readonly interactiveStepId?: string | null;
  /** Card that should take heading focus after start, continue or selection. */
  readonly focusStepId?: string | null;
  readonly busyStepId?: string | null;
  readonly disabledReason?: string | null;
  readonly error?: (StudyNotice & { readonly stepId?: string }) | null;
  readonly notice?: (StudyNotice & { readonly stepId?: string }) | null;
  /** Active exercise controls for the live exercise step. */
  readonly exercise?: ExerciseControls;
  readonly onBegin?: (stepId: string) => void;
  readonly onReveal?: (stepId: string) => void;
  readonly onSkip?: (stepId: string) => void;
  readonly onConfirm?: (stepId: string, outcome: StudyOutcome) => void;
  readonly onContinue?: (stepId: string) => void;
  readonly onFinish?: (stepId: string) => void;
}

export interface StudyActionBarProps {
  readonly hasResume?: boolean;
  /** Label for the start action when no resumable step exists. */
  readonly startLabel?: 'Start' | 'Continue';
  readonly onStart?: () => void;
  readonly onContinue?: () => void;
  readonly onNext?: () => void;
  readonly onReview?: () => void;
  readonly onCheckLevel?: () => void;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string | null;
}

export interface StudyHomeResume {
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly conceptTitle: string;
  readonly topic: string;
  readonly reason: StudyReason;
  readonly phase: StudyPhase;
  readonly mode: StudyMode;
}

export interface StudyHomeRecommendation {
  readonly title: string;
  readonly reason: StudyReason;
  readonly topic: string;
}

export interface StudyFirstConceptFormProps {
  readonly title: string;
  readonly reference: string;
  readonly onTitleChange: (value: string) => void;
  readonly onReferenceChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string | null;
  readonly titleError?: string | null;
  readonly referenceError?: string | null;
  readonly error?: string | null;
  readonly saved?: boolean;
  readonly confirmed?: boolean;
  readonly refreshing?: boolean;
  readonly refreshError?: string | null;
  readonly onRetryRefresh?: () => void;
}

export interface StudyPlacementConcept {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly mastery: StudyMastery;
}

export interface StudyPlacementPickerProps {
  readonly concepts: readonly StudyPlacementConcept[];
  readonly selectedId?: string | null;
  /** Moves keyboard/accessibility focus to the picker heading when it opens. */
  readonly focusHeading?: boolean;
  readonly onSelect: (conceptId: string) => void;
  readonly busy?: boolean;
  readonly busyConceptId?: string | null;
  readonly disabled?: boolean;
  readonly disabledReason?: string | null;
  readonly loading?: boolean;
  readonly error?: StudyNotice | null;
  readonly refreshing?: boolean;
  readonly refreshError?: string | null;
  readonly onRefresh?: () => void;
  readonly onCancel?: () => void;
  readonly emptyContent?: ReactNode;
}

export interface StudyEmptyNoticeProps {
  readonly reason: StudyEmptyReason;
  readonly nextReviewAt?: string;
  readonly unmetPrerequisites?: readonly string[];
  readonly onRefresh?: () => void;
  readonly refreshing?: boolean;
  readonly onFinish?: () => void;
  readonly onStart?: () => void;
  readonly disabled?: boolean;
}

export interface StudyHomePanelProps {
  readonly loading?: boolean;
  readonly stale?: boolean;
  readonly error?: StudyNotice | null;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly resume?: StudyHomeResume | null;
  /** Next eligible item when no resume is available and the plan is fresh and non-empty. */
  readonly recommendation?: StudyHomeRecommendation | null;
  readonly busy?: boolean;
  readonly disabledReason?: string | null;
  readonly onStart?: () => void;
  readonly onContinue?: () => void;
  readonly onNext?: () => void;
  readonly onReview?: () => void;
  readonly onCheckLevel?: () => void;
  readonly empty?: StudyEmptyReason | null;
  readonly nextReviewAt?: string;
  readonly unmetPrerequisites?: readonly string[];
  readonly onFinish?: () => void;
  /** Only true after confirmed empty graph data. */
  readonly graphEmpty?: boolean;
  readonly firstConcept?: StudyFirstConceptFormProps | null;
  readonly placementPicker?: StudyPlacementPickerProps | null;
}
