// Catalog diagnostics are not public copy. Only known reasons may reach a label or announcement.
export function safeModelReason(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case 'missing':
      return 'The selected model is no longer configured. Choose another model.';
    case 'unreachable':
      return 'Provider is unreachable.';
    case 'disabled':
      return 'This model is disabled.';
    case 'unauthenticated':
      return 'The provider is not authenticated.';
    case 'not_installed':
      return 'The provider executable is not installed.';
    case 'disconnected':
      return 'Connect to the daemon to use this model.';
    case 'stale':
      return 'The provider catalog has not been refreshed yet.';
    default:
      return fallback;
  }
}
