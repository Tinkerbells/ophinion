/**
 * Releases a browser object URL created by the attachment picker; a no-op for native file URIs.
 * Ownership-aware callers invoke this only after the last owner of an attachment lets go.
 */
export function releaseAttachmentUri(uri: string): void {
  if (!uri.startsWith('blob:')) return;
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  URL.revokeObjectURL(uri);
}
