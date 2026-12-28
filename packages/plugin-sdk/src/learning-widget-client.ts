import { PluginError } from './plugin-error.js';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  learningWidgetReference,
  parseLearningWidgetReference,
  validateLearningWidgetContribution,
  type LearningWidgetContribution,
  type LearningWidgetKind,
} from './learning-widgets.js';

export interface LearningWidgetOption {
  readonly id: string;
  readonly label: string;
}

export interface LearningWidgetLink {
  readonly owner: string;
  readonly name: string;
  readonly version: number;
}

export type LearningWidgetBlockView =
  | {
      readonly id: string;
      readonly kind: 'ordering';
      readonly label: string;
      readonly options: readonly LearningWidgetOption[];
      readonly widget: LearningWidgetLink;
    }
  | {
      readonly id: string;
      readonly kind: 'matching';
      readonly label: string;
      readonly options: readonly LearningWidgetOption[];
      readonly targets: readonly LearningWidgetOption[];
      readonly widget: LearningWidgetLink;
    }
  | {
      readonly id: string;
      readonly kind: 'codeTrace';
      readonly label: string;
      readonly text: string;
      readonly widget: LearningWidgetLink;
    };

export interface LearningWidgetSelectionChangeEvent {
  readonly type: 'selection.change';
  readonly selection: readonly string[];
}

export type LearningWidgetEvent = LearningWidgetSelectionChangeEvent;

export interface LearningWidgetRendererProps {
  readonly block: LearningWidgetBlockView;
  readonly descriptor: LearningWidgetContribution;
  readonly selection: readonly string[];
  readonly editable: boolean;
  readonly disabled: boolean;
  readonly emit: (event: LearningWidgetEvent) => void;
}

/** Native UI supplies its own component type (for example React's ComponentType). */
export type LearningWidgetRenderer = (props: LearningWidgetRendererProps) => unknown;

export interface LearningWidgetClientEntry<TComponent> {
  readonly reference: string;
  readonly contribution: LearningWidgetContribution;
  readonly component: TComponent;
}

export type LearningWidgetClientResolution<TComponent> =
  | { readonly available: true; readonly entry: LearningWidgetClientEntry<TComponent> }
  | {
      readonly available: false;
      readonly reason: 'unavailable' | 'incompatible';
      readonly fallback: string;
    };

export interface LearningWidgetRegisterOptions {
  readonly signal?: AbortSignal;
}

export interface LearningWidgetClientRegistry<TComponent = LearningWidgetRenderer> {
  readonly size: number;
  register(
    contribution: LearningWidgetContribution,
    component: TComponent,
    options?: LearningWidgetRegisterOptions,
  ): () => void;
  get(reference: string): LearningWidgetClientEntry<TComponent> | undefined;
  entries(): readonly LearningWidgetClientEntry<TComponent>[];
  resolve(
    reference: string,
    options?: { readonly fallback?: string },
  ): LearningWidgetClientResolution<TComponent>;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export const LEARNING_WIDGET_UNAVAILABLE_FALLBACK =
  'This interactive widget is unavailable. Use the readable prompt and submit a manual answer.';

const APPROVED_EVENT_TYPES: Readonly<Record<string, true>> = {
  'selection.change': true,
};

export function isApprovedLearningWidgetEvent(
  descriptor: Pick<LearningWidgetContribution, 'events'>,
  event: LearningWidgetEvent,
): boolean {
  if (typeof event !== 'object' || event === null) return false;
  if (typeof event.type !== 'string' || APPROVED_EVENT_TYPES[event.type] !== true) return false;
  if (!descriptor.events.includes(event.type)) return false;
  if (event.type !== 'selection.change') return false;
  return (
    Array.isArray(event.selection) &&
    event.selection.every((optionId) => typeof optionId === 'string')
  );
}

interface RegistryRecord<TComponent> {
  readonly entry: LearningWidgetClientEntry<TComponent>;
}

function validateComponent<TComponent>(component: TComponent): void {
  const valid =
    typeof component === 'function' ||
    (typeof component === 'object' && component !== null && !Array.isArray(component));
  if (!valid) {
    throw new PluginError('invalid_entry', 'Learning widget renderer must be a component.');
  }
}

function fallbackForReference(reference: string, requested: string | undefined): string {
  if (requested !== undefined && requested.trim().length > 0) return requested;
  const parsed = parseLearningWidgetReference(reference);
  if (parsed === undefined || parsed.version !== 1) return LEARNING_WIDGET_UNAVAILABLE_FALLBACK;
  const firstParty = FIRST_PARTY_LEARNING_WIDGETS.find(
    (widget) => learningWidgetReference(widget) === reference,
  );
  return firstParty?.fallback ?? LEARNING_WIDGET_UNAVAILABLE_FALLBACK;
}

class LearningWidgetRegistry<TComponent> implements LearningWidgetClientRegistry<TComponent> {
  private readonly records = new Map<string, RegistryRecord<TComponent>>();
  private readonly listeners = new Set<() => void>();

  get size(): number {
    return this.records.size;
  }

  register(
    contribution: LearningWidgetContribution,
    component: TComponent,
    options: LearningWidgetRegisterOptions = {},
  ): () => void {
    const normalized = validateLearningWidgetContribution(contribution);
    validateComponent(component);
    const reference = learningWidgetReference(normalized);
    if (this.records.has(reference)) {
      throw new PluginError('duplicate_contribution', 'Learning widget renderer already exists.');
    }
    const signal = options.signal;
    if (signal?.aborted === true) {
      throw new PluginError('inactive_context', 'Learning widget registration signal is aborted.');
    }
    if (signal !== undefined && typeof signal.addEventListener !== 'function') {
      throw new PluginError('invalid_entry', 'Learning widget registration signal is invalid.');
    }
    const entry: LearningWidgetClientEntry<TComponent> = Object.freeze({
      reference,
      contribution: normalized,
      component,
    });
    const record: RegistryRecord<TComponent> = Object.freeze({ entry });
    this.records.set(reference, record);
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      signal?.removeEventListener('abort', dispose);
      if (this.records.get(reference) !== record) return;
      this.records.delete(reference);
      this.notify();
    };
    if (signal !== undefined) {
      signal.addEventListener('abort', dispose, { once: true });
    }
    this.notify();
    return dispose;
  }

  get(reference: string): LearningWidgetClientEntry<TComponent> | undefined {
    return this.records.get(reference)?.entry;
  }

  entries(): readonly LearningWidgetClientEntry<TComponent>[] {
    const entries: LearningWidgetClientEntry<TComponent>[] = [];
    for (const record of this.records.values()) entries.push(record.entry);
    return Object.freeze(entries);
  }

  resolve(
    reference: string,
    options: { readonly fallback?: string } = {},
  ): LearningWidgetClientResolution<TComponent> {
    const entry = this.records.get(reference)?.entry;
    if (entry !== undefined) return Object.freeze({ available: true, entry });
    const parsed = parseLearningWidgetReference(reference);
    const reason = parsed !== undefined && parsed.version !== 1 ? 'incompatible' : 'unavailable';
    return Object.freeze({
      available: false,
      reason,
      fallback: fallbackForReference(reference, options.fallback),
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    if (this.records.size === 0) return;
    this.records.clear();
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A failing observer must not break widget registration or disposal.
      }
    }
  }
}

export function createLearningWidgetRegistry<
  TComponent = LearningWidgetRenderer,
>(): LearningWidgetClientRegistry<TComponent> {
  return new LearningWidgetRegistry<TComponent>();
}

export type { LearningWidgetContribution, LearningWidgetKind };
