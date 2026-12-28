// New file (not derived from Paseo): dispatches a trusted tutor effect attached to an assistant
// message to its presentation, assessment or program block.

import type { StudyNotice } from '../study/types';
import { TutorAssessmentCard } from './tutor-assessment-card';
import { TutorPresentCard } from './tutor-present-card';
import { TutorProgramCard } from './tutor-program-card';
import type { TutorEffect, TutorProgramReview, TutorWorkspaceActions } from './types';

function scopedNotice(
  notice: (StudyNotice & { readonly messageId?: string }) | null | undefined,
  messageId: string,
): StudyNotice | null {
  if (notice === undefined || notice === null) return null;
  if (notice.messageId !== undefined && notice.messageId !== messageId) return null;
  return { title: notice.title, message: notice.message };
}

export function TutorEffectCard({
  messageId,
  effect,
  programState,
  staleProgram = false,
  hidePresentBody = false,
  actions,
}: {
  readonly messageId: string;
  readonly effect: TutorEffect;
  readonly programState?: TutorProgramReview | null;
  readonly staleProgram?: boolean;
  readonly hidePresentBody?: boolean;
  readonly actions: TutorWorkspaceActions | undefined;
}) {
  const busy = actions?.busyMessageId === messageId;
  const error = scopedNotice(actions?.error, messageId);
  const notice = scopedNotice(actions?.notice, messageId);
  const dismiss = () => {
    actions?.onDismissEffect?.(messageId, effect);
  };
  const matchingProgramState = programState?.program.messageId === messageId ? programState : null;
  const isStaleProgram =
    staleProgram === true || (programState != null && matchingProgramState === null);
  if (effect.kind === 'present') {
    return <TutorPresentCard effect={effect} hideBody={hidePresentBody} />;
  }
  if (effect.kind === 'assessment') {
    return (
      <TutorAssessmentCard
        messageId={messageId}
        effect={effect}
        activeStep={actions?.activeStep}
        busy={busy}
        disabledReason={actions?.disabledReason}
        error={error}
        notice={notice}
        onConfirm={actions?.onConfirmAssessment}
        onDismiss={dismiss}
      />
    );
  }
  return (
    <TutorProgramCard
      messageId={messageId}
      goal={effect.goal}
      state={matchingProgramState}
      busy={busy}
      disabledReason={actions?.disabledReason}
      error={error}
      notice={notice}
      onGenerate={actions?.onGenerateProgram}
      onRetry={actions?.onRetryProgram}
      staleProgram={isStaleProgram}
      onCancel={actions?.onCancelProgram}
      onReject={actions?.onRejectProgram}
      onRevise={actions?.onReviseProgram}
      onApply={actions?.onApplyProgram}
      onStartLearning={actions?.onStartLearning}
      onCheckLevel={actions?.onCheckLevel}
      onOpenGraph={actions?.onOpenGraph}
      onDismiss={dismiss}
    />
  );
}
