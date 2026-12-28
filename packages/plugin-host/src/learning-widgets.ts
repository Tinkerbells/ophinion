import {
  defineExtensionPoint,
  learningWidgetReference,
  LEARNING_WIDGET_MAX_CONTRACTS,
  LEARNING_WIDGET_POINT_NAME,
  validateLearningWidgetContribution,
  type PluginExtensionPoint,
  type LearningWidgetContribution,
} from '@ophinion/plugin-sdk';
import type { PluginHost } from './host.js';

export {
  FIRST_PARTY_LEARNING_WIDGETS,
  LEARNING_WIDGET_EVENT_NAMES,
  LEARNING_WIDGET_KINDS,
  LEARNING_WIDGET_MAX_CONTRACTS,
  LEARNING_WIDGET_POINT_NAME,
  LEARNING_WIDGET_RESERVED_NAMES,
  LEARNING_WIDGET_VERSION,
  learningWidgetReference,
  parseLearningWidgetReference,
  validateLearningWidgetContribution,
  type LearningWidgetContribution,
  type LearningWidgetKind,
  type LearningWidgetReference,
} from '@ophinion/plugin-sdk';

/** Host extension point for versioned learning widget metadata contributed by plugins. */
export const learningWidgetPoint: PluginExtensionPoint<LearningWidgetContribution> =
  defineExtensionPoint(LEARNING_WIDGET_POINT_NAME);

/**
 * Returns currently active, owner-checked and compatible v1 widget descriptors in registration
 * order. Malformed or incompatible entries are skipped so the reader can fall back safely.
 */
export function learningWidgets(host: PluginHost): readonly LearningWidgetContribution[] {
  const widgets: LearningWidgetContribution[] = [];
  const seen = new Set<string>();
  for (const contribution of host.getContributions(learningWidgetPoint)) {
    let normalized: LearningWidgetContribution;
    try {
      normalized = validateLearningWidgetContribution(contribution.value, {
        expectedOwner: contribution.pluginId,
        contributionId: contribution.id,
      });
    } catch {
      continue;
    }
    const reference = learningWidgetReference(normalized);
    if (seen.has(reference)) continue;
    seen.add(reference);
    widgets.push(normalized);
    if (widgets.length >= LEARNING_WIDGET_MAX_CONTRACTS) break;
  }
  return Object.freeze(widgets);
}
