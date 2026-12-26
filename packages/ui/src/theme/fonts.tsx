import { createContext, useContext, type ComponentPropsWithRef } from 'react';
import { StyleSheet, Text, type TextStyle } from 'react-native';
import { typography } from '../tokens';
import { resolveFamily } from './font-platform';

import { defaultFonts, type FontPreferences, type FontRole } from '../tokens';
export { defaultFonts, type FontPreferences } from '../tokens';
export const FontContext = createContext<FontPreferences>(defaultFonts);

export function useFontStyle(
  role: FontRole,
  baseSize: number = typography.fontSize.body,
  baseHeight: number = typography.lineHeight.body,
) {
  const fonts = useContext(FontContext);
  const choice = role === 'prompt' && !fonts.separate ? fonts.interface : fonts[role];
  const fontSize =
    role === 'interface'
      ? Math.max(12, Math.round((baseSize * choice.size) / defaultFonts.interface.size))
      : choice.size;
  return {
    fontFamily: resolveFamily(choice.family, role === 'code'),
    fontSize,
    lineHeight: Math.round((baseHeight * fontSize) / baseSize),
    WebkitFontSmoothing: fonts.smoothing ? 'antialiased' : 'auto',
  } as const;
}

/** Apply the interface scale once, including labels rendered inside controls and portals. */
export function InterfaceText({ style, className, ...props }: ComponentPropsWithRef<typeof Text>) {
  const base: TextStyle = StyleSheet.flatten(style) ?? {};
  let size = base.fontSize;
  if (size === undefined) {
    if (className?.includes('text-caption')) size = typography.fontSize.caption;
    else if (className?.includes('text-body')) size = typography.fontSize.body;
    else size = typography.fontSize.label;
  }
  const height = base.lineHeight ?? { 12: 16, 14: 20 }[size] ?? 24;
  const font = useFontStyle('interface', size, height);
  return <Text {...props} className={className} style={[style, font]} />;
}
