// New file (not derived from Paseo): shared client registry and supported widget list for native
// learning widgets.

import type { ComponentType } from 'react';
import {
  createLearningWidgetRegistry,
  type LearningWidgetClientRegistry,
  type LearningWidgetRendererProps,
  type LearningWidgetSelectionChangeEvent,
} from '@ophinion/plugin-sdk/client';

export type LearningWidgetComponent = ComponentType<LearningWidgetRendererProps>;
export type LearningWidgetComponentRegistry = LearningWidgetClientRegistry<LearningWidgetComponent>;

/** Module default registry for the app lifetime; plugins register additional references on it. */
export const learningWidgetRegistry = createLearningWidgetRegistry<LearningWidgetComponent>();

const supportedReferences: string[] = [];

/** Live references of the currently registered widget components, in registration order. */
export const supportedLearningWidgets: readonly string[] = supportedReferences;

let registryRevision = 0;

function syncRegistryState(): void {
  registryRevision += 1;
  supportedReferences.splice(
    0,
    supportedReferences.length,
    ...learningWidgetRegistry.entries().map((entry) => entry.reference),
  );
}

learningWidgetRegistry.subscribe(syncRegistryState);

export function subscribeLearningWidgetRegistry(listener: () => void): () => void {
  return learningWidgetRegistry.subscribe(listener);
}

export function learningWidgetRegistryRevision(): number {
  return registryRevision;
}

export function selectionChangeEvent(
  selection: readonly string[],
): LearningWidgetSelectionChangeEvent {
  return { type: 'selection.change', selection: [...selection] };
}
