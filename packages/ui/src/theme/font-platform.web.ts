import { typography } from '../tokens';

type FontWindow = Window & { queryLocalFonts?: () => Promise<{ family: string }[]> };
export const supportsSmoothing =
  typeof CSS !== 'undefined' && CSS.supports('-webkit-font-smoothing', 'antialiased');
export const manualFontEntry = true;
export function isAvailable(name: string) {
  if (fontFamilies.includes(name)) return true;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return false;
  const sample = 'iWlO1m0@.,789';
  return ['serif', 'monospace'].some((fallback) => {
    context.font = '32px ' + fallback;
    const baseline = context.measureText(sample).width;
    context.font = '32px ' + JSON.stringify(name) + ', ' + fallback;
    return context.measureText(sample).width !== baseline;
  });
}
export const fontFamilies = ['system-ui', 'sans-serif', 'serif', 'monospace'];
export const canListFonts =
  typeof window !== 'undefined' && !!(window as FontWindow).queryLocalFonts;
export async function listFonts() {
  const fonts = await (window as FontWindow).queryLocalFonts?.();
  if (!fonts?.length) return [];
  return [...new Set([...fontFamilies, ...fonts.map((font) => font.family)])].sort((a, b) =>
    a.localeCompare(b),
  );
}
export function resolveFamily(name: string, mono: boolean) {
  const fallback = mono ? typography.fontFamily.mono : typography.fontFamily.sans;
  if (!name) return fallback;
  return `${fontFamilies.includes(name) ? name : JSON.stringify(name)}, ${fallback}`;
}
export function isFixedWidth(name: string) {
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return false;
  context.font = `32px ${resolveFamily(name, false)}`;
  return context.measureText('iii').width === context.measureText('WWW').width;
}
