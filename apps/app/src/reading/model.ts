// New file (not derived from Paseo): app-local MobX view model for session reading preferences.

import type { Appearance } from '@ophinion/ui/tokens';
import { actionBound, computed, makeObservable, observableRef } from 'mobx';

export type ReadingSettings = {
  appearance: Appearance;
  large: boolean;
  sample: string;
};

export type ReadingPatch = Partial<ReadingSettings>;

const BLANK_SAMPLE_ERROR = 'Enter a reading sample before applying.';

const DEFAULT_SETTINGS: ReadingSettings = {
  appearance: 'system',
  large: false,
  sample:
    'High ridges catch passing clouds and turn them into rain, while snowfields slowly release meltwater into streams far below. A mountain shapes every valley it feeds and every field beyond its slopes.\n\n' +
    'Water returns to the sky as vapour, gathers into clouds, and falls again on the same high ridges. Each cycle links summit to river, river to sea, and sea back to mountain rain.',
};

function settingsDiffer(left: ReadingSettings, right: ReadingSettings): boolean {
  return (
    left.appearance !== right.appearance ||
    left.large !== right.large ||
    left.sample !== right.sample
  );
}

/**
 * Applied and draft session reading preferences. Applied values change only through `apply()`,
 * which validates the draft as a whole; discarding leaves the applied snapshot untouched.
 */
export class ReadingModel {
  applied: ReadingSettings = DEFAULT_SETTINGS;
  draft: ReadingSettings | null = null;
  error: string | null = null;
  confirming = false;

  constructor() {
    makeObservable(this, {
      applied: observableRef,
      draft: observableRef,
      error: observableRef,
      confirming: observableRef,
      preview: computed,
      edit: actionBound,
      update: actionBound,
      apply: actionBound,
      cancel: actionBound,
      resume: actionBound,
      discard: actionBound,
    });
  }

  get preview(): ReadingSettings {
    return this.draft ?? this.applied;
  }

  edit(): void {
    if (this.draft !== null) return;
    this.draft = this.applied;
    this.error = null;
    this.confirming = false;
  }

  update(patch: ReadingPatch): void {
    if (this.draft === null) return;
    const next: ReadingSettings = { ...this.draft, ...patch };
    this.draft = next;
    if (next.sample.trim().length > 0) this.error = null;
  }

  apply(): void {
    if (this.draft === null) return;
    if (this.draft.sample.trim().length === 0) {
      this.error = BLANK_SAMPLE_ERROR;
      return;
    }
    this.applied = this.draft;
    this.draft = null;
    this.error = null;
    this.confirming = false;
  }

  cancel(): void {
    if (this.draft === null) return;
    if (settingsDiffer(this.draft, this.applied)) {
      this.confirming = true;
      return;
    }
    this.draft = null;
    this.error = null;
    this.confirming = false;
  }

  resume(): void {
    this.confirming = false;
  }

  discard(): void {
    this.draft = null;
    this.error = null;
    this.confirming = false;
  }
}
