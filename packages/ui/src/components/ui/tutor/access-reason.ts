import type { Translate } from '../../../messages';

// Daemon messages are not translation keys. Only map known public reasons.
export function accessReason(reason: string | undefined, t: Translate) {
  switch (reason?.trim()) {
    case 'Enable provider tools in Models to use the tutor.':
      return t('providerTools');
    case 'This model cannot isolate tutor tools. Use plain chat or study manually.':
      return t('incompatible');
    case 'Allow chat in Models before enabling the tutor.':
      return t('allowChat');
    default:
      return reason?.trim();
  }
}
