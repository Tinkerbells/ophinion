/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/app/src/styles/theme.ts (semantic theme variables and resolution).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { View, useColorScheme } from 'react-native';
import { vars } from 'nativewind';

import { light, type Appearance, type Colors } from '../tokens';
import {
  createThemeState,
  normalizeColorScheme,
  updateThemeState,
  type ThemeState,
} from './resolve';
import { themeVariables } from './variables';

const ThemeContext = createContext<Colors>(light);
const ThemeSchemeContext = createContext<'light' | 'dark'>('light');

export interface ThemeProviderProps {
  appearance: Appearance;
  lightTheme?: 'light' | 'paper';
  children: ReactNode;
  custom?: unknown;
  onInvalid?: (reason: string) => void;
}

export interface ThemeSurfaceProps {
  children?: ReactNode;
  className?: string;
}

export function useTheme(): Colors {
  return useContext(ThemeContext);
}

/** The resolved light/dark axis for platform widgets that need it, such as diagrams. */
export function useThemeScheme(): 'light' | 'dark' {
  return useContext(ThemeSchemeContext);
}

/** Applies the active semantic colors as NativeWind variables for any root, including portals. */
export function ThemeSurface({ children, className }: ThemeSurfaceProps) {
  const colors = useTheme();
  const style = useMemo(() => vars(themeVariables(colors)), [colors]);
  return (
    <View className={className} style={style}>
      {children}
    </View>
  );
}

export function ThemeProvider({
  appearance: mode,
  lightTheme = 'light',
  children,
  custom,
  onInvalid,
}: ThemeProviderProps) {
  const systemColorScheme = useColorScheme();
  const colorScheme = normalizeColorScheme(systemColorScheme);
  const appearance = mode === 'system' && colorScheme === 'light' ? lightTheme : mode;
  const [state, setState] = useState<ThemeState>(() =>
    createThemeState(appearance, colorScheme, custom),
  );

  let active = state;
  if (
    state.appearance !== appearance ||
    state.colorScheme !== colorScheme ||
    !Object.is(state.custom, custom)
  ) {
    active = updateThemeState(state, appearance, colorScheme, custom);
  }

  const onInvalidRef = useRef(onInvalid);
  useEffect(() => {
    onInvalidRef.current = onInvalid;
  }, [onInvalid]);

  const lastRejectedRef = useRef<{ reason: string; custom: unknown } | null>(null);
  useEffect(() => {
    const reason = active.rejectedReason;
    if (reason === undefined) {
      lastRejectedRef.current = null;
      return;
    }
    const last = lastRejectedRef.current;
    if (last && last.reason === reason && Object.is(last.custom, active.custom)) return;
    lastRejectedRef.current = { reason, custom: active.custom };
    onInvalidRef.current?.(reason);
  }, [active.rejectedReason, active.custom]);

  if (active !== state) setState(active);

  const scheme: 'light' | 'dark' =
    active.appearance === 'dark' ||
    (active.appearance === 'system' && active.colorScheme === 'dark')
      ? 'dark'
      : 'light';

  return (
    <ThemeContext.Provider value={active.colors}>
      <ThemeSchemeContext.Provider value={scheme}>
        <ThemeSurface className="flex-1">{children}</ThemeSurface>
      </ThemeSchemeContext.Provider>
    </ThemeContext.Provider>
  );
}
