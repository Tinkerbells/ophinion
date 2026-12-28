import { focusTarget } from './focus-target';

export function focusOnMount(element: unknown) {
  if (!(element instanceof HTMLElement)) return;
  element.tabIndex = -1;
  focusTarget(element);
}
