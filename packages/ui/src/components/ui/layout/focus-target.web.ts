type Focusable = { focus: () => void };

function isFocusable(value: unknown): value is Focusable {
  return (
    value !== null &&
    typeof value === 'object' &&
    'focus' in value &&
    typeof value.focus === 'function'
  );
}

/** Moves keyboard focus to a mounted DOM control without changing its tab order. */
export function focusTarget(element: unknown): void {
  if (isFocusable(element)) element.focus();
}
