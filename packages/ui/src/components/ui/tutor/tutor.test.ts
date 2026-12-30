import { describe, expect, test } from 'vitest';

import { englishTranslate } from '../../../messages';
import {
  formatProgramAttempts,
  formatProgramConceptCount,
  formatProgramDiffSummary,
  PROGRAM_SHOW_MORE_LABEL,
  PROGRAM_STALE_CAPTION,
  programArticleLabel,
  TUTOR_PRESENT_TITLES,
  TUTOR_PROGRAM_CONCEPT_STATUS_MESSAGES,
  TUTOR_PROGRAM_HEADINGS,
  TUTOR_PROGRAM_STATUS_LABELS,
  TUTOR_PROGRAM_STATUS_TONES,
  tutorSwitchLabel,
} from './copy';

const translateAll = (record: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, englishTranslate(value as never)]),
  );

describe('tutor copy contract', () => {
  test('presentation titles cover every mode', () => {
    expect(translateAll(TUTOR_PRESENT_TITLES)).toEqual({
      explain: 'Tutor explanation',
      question: 'Tutor question',
      hint: 'Hint',
      example: 'Worked example',
      interview: 'Interview question',
    });
    expect(englishTranslate('withAssistance')).toBe('With assistance');
  });

  test('program headings, badges and tones stay stable', () => {
    expect(translateAll(TUTOR_PROGRAM_HEADINGS)).toEqual({
      offer: 'Draft a learning program',
      queued: 'Generating program',
      running: 'Generating program',
      ready: 'Review program',
      failed: 'Program generation failed',
      cancelled: 'Program generation cancelled',
      applied: 'Program applied',
      rejected: 'Program rejected',
    });
    expect(translateAll(TUTOR_PROGRAM_STATUS_LABELS)).toEqual({
      queued: 'Queued',
      running: 'Running',
      ready: 'Ready for review',
      failed: 'Failed',
      cancelled: 'Cancelled',
      applied: 'Applied',
      rejected: 'Rejected',
    });
    expect(TUTOR_PROGRAM_STATUS_TONES.failed).toBe('danger');
    expect(TUTOR_PROGRAM_STATUS_TONES.ready).toBe('success');
    expect(translateAll(TUTOR_PROGRAM_CONCEPT_STATUS_MESSAGES)).toEqual({
      created: 'New',
      updated: 'Updated',
      unchanged: 'Unchanged',
    });
  });

  test('program accessible names distinguish offer, review and lifecycle', () => {
    expect(englishTranslate(programArticleLabel(false, undefined))).toBe('Program offer');
    expect(englishTranslate(programArticleLabel(true, 'queued'))).toBe('Program generation');
    expect(englishTranslate(programArticleLabel(true, 'failed'))).toBe('Program generation');
    expect(englishTranslate(programArticleLabel(true, 'ready'))).toBe('Program review');
    expect(englishTranslate(programArticleLabel(true, 'applied'))).toBe('Program applied');
  });

  test('consent switch labels are distinct per model', () => {
    expect(tutorSwitchLabel('GPT-4o', englishTranslate)).toBe('Allow tutor tools for GPT-4o');
    expect(tutorSwitchLabel('  Claude Sonnet  ', englishTranslate)).toBe(
      'Allow tutor tools for Claude Sonnet',
    );
    expect(tutorSwitchLabel(undefined, englishTranslate)).toBe('Allow tutor tools');
    expect(tutorSwitchLabel('   ', englishTranslate)).toBe('Allow tutor tools');
  });

  test('formatting helpers keep attempt counts and diff summary legible', () => {
    expect(formatProgramAttempts(1, 2, englishTranslate)).toBe('Attempt 1 of 2');
    expect(formatProgramConceptCount(50, 120, englishTranslate)).toBe(
      'Showing 50 of 120 concepts.',
    );
    expect(englishTranslate(PROGRAM_SHOW_MORE_LABEL)).toBe('Show more concepts');
    expect(englishTranslate(PROGRAM_STALE_CAPTION)).toBe(
      'This program offer is from an earlier message. Use the latest program offer.',
    );
    expect(
      formatProgramDiffSummary(
        {
          created: 3,
          updated: 1,
          unchanged: 1,
          prerequisitesChanged: 3,
        },
        englishTranslate,
      ),
    ).toBe('3 new · 1 updated · 1 unchanged · 3 prerequisite changes');
  });
});
