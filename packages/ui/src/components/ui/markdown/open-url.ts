// Native behavior: open validated external URLs with the platform browser.
import { Linking } from 'react-native';

export function openExternalUrl(url: string): Promise<void> {
  return Linking.openURL(url).then(() => undefined);
}
