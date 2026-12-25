// New file (not derived from Paseo): measures the unconstrained web textarea so the composer
// shrinks again after deleting text, not only growing.

/** Reads the textarea's content height with its explicit height removed for one layout. */
export function measureComposerInput(node: unknown): number | null {
  if (typeof HTMLElement === 'undefined' || !(node instanceof HTMLTextAreaElement)) return null;
  const previousHeight = node.style.height;
  node.style.height = 'auto';
  const height = node.scrollHeight;
  node.style.height = previousHeight;
  return height > 0 ? height : null;
}
