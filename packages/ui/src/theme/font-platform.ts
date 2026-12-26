import { Platform } from 'react-native';

export const supportsSmoothing = false;
export const fontFamilies = Platform.select({
  ios: ['Avenir Next', 'Georgia', 'Helvetica Neue', 'Menlo', 'Courier New'],
  default: ['sans-serif', 'serif', 'monospace', 'sans-serif-condensed'],
});
export const canListFonts = false;
export const manualFontEntry = false;
export function isAvailable(name: string) {
  return fontFamilies.includes(name);
}
export async function listFonts(): Promise<string[]> {
  return fontFamilies;
}
export function isFixedWidth(name: string) {
  return ['Menlo', 'Courier New', 'monospace'].includes(name);
}
export function resolveFamily(name: string, mono: boolean) {
  return name || (mono ? Platform.select({ ios: 'Menlo', default: 'monospace' }) : undefined);
}
