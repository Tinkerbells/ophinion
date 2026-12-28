// New file (not derived from Paseo): pure answer-submission gating shared by the composer and
// the manual fallback action.

export interface AnswerSubmitState {
  readonly structured: boolean;
  readonly canSubmit: boolean;
  readonly required: boolean;
  readonly sending: boolean;
  readonly busy: boolean;
  readonly draftBlank: boolean;
}

export function answerSubmitEnabled(state: AnswerSubmitState): boolean {
  if (!state.canSubmit || state.sending || state.busy) return false;
  if (state.structured) return true;
  return !state.required || !state.draftBlank;
}

export interface ManualAnswerState {
  readonly structured: boolean;
  readonly canSubmit: boolean;
  readonly required: boolean;
  readonly draftBlank: boolean;
}

export function manualAnswerEnabled(state: ManualAnswerState): boolean {
  if (!state.canSubmit) return false;
  if (state.structured) return true;
  return !state.required || !state.draftBlank;
}
