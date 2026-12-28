import { describe, expect, test } from 'vitest';

import { answerSubmitEnabled, manualAnswerEnabled } from './composer-answer';

const base = {
  structured: false,
  canSubmit: true,
  required: true,
  sending: false,
  busy: false,
  draftBlank: false,
} as const;

describe('answer submission gating', () => {
  test('required text answers need a non-blank draft', () => {
    expect(answerSubmitEnabled(base)).toBe(true);
    expect(answerSubmitEnabled({ ...base, draftBlank: true })).toBe(false);
    expect(answerSubmitEnabled({ ...base, required: false, draftBlank: true })).toBe(true);
  });

  test('structured answers submit without composer text when selection allows it', () => {
    expect(answerSubmitEnabled({ ...base, structured: true, draftBlank: true })).toBe(true);
    expect(answerSubmitEnabled({ ...base, structured: true, canSubmit: false })).toBe(false);
    expect(answerSubmitEnabled({ ...base, structured: true, sending: true })).toBe(false);
    expect(answerSubmitEnabled({ ...base, structured: true, busy: true })).toBe(false);
  });

  test('manual submission follows the same blank and selection rules', () => {
    const manual = {
      structured: false,
      canSubmit: true,
      required: true,
      draftBlank: false,
    } as const;
    expect(manualAnswerEnabled(manual)).toBe(true);
    expect(manualAnswerEnabled({ ...manual, draftBlank: true })).toBe(false);
    expect(manualAnswerEnabled({ ...manual, structured: true, draftBlank: true })).toBe(true);
    expect(manualAnswerEnabled({ ...manual, structured: true, canSubmit: false })).toBe(false);
  });
});
