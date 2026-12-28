import { supportedLearningWidgets } from '@ophinion/ui';
import { actionBound, createAtom, makeObservable, observable } from 'mobx';

const none: readonly string[] = [];

/** A local display preference, never a grant to the selected model. */
class LearningWidgets {
  enabled = true;
  private readonly catalog = createAtom('learningWidgetCatalog');

  constructor() {
    makeObservable(this, { enabled: observable, setEnabled: actionBound });
  }

  get supported(): readonly string[] {
    if (!this.enabled) return none;
    this.catalog.reportObserved();
    return supportedLearningWidgets;
  }

  catalogChanged(): void {
    this.catalog.reportChanged();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }
}

export const learningWidgets = new LearningWidgets();
