// Catalog diagnostics are not public copy. Only known reasons may reach a label or announcement.
export function safeModelReason(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case 'unreachable':
      return 'Provider is unreachable.';
    case 'disabled':
      return 'This model is disabled.';
    default:
      return fallback;
  }
}
