/*
 * Copyright 2026 Ophinion contributors.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { createCSSAnimatedComponent, cubicBezier } from 'react-native-reanimated';

import { motion, useReducedMotion } from '../../../motion';

/** Paseo's desktop dialog fade: opacity only, 160 ms. */
export const DIALOG_FADE_MS = 160;

export const DESKTOP_BACKDROP_OPACITY = 0.55;
export const COMPACT_BACKDROP_OPACITY = 0.45;

export const OVERLAY_EASE = cubicBezier(
  motion.ease[0],
  motion.ease[1],
  motion.ease[2],
  motion.ease[3],
);

export const OverlayAnimatedView = createCSSAnimatedComponent(View);

export interface OverlayPresenceOptions {
  open: boolean;
  /** The host is mounted (native Modal visible or web dialog in the tree). */
  rendered: boolean;
  compact: boolean;
  onExited: () => void;
}

function exitDurationFor(reduced: boolean, compact: boolean): number {
  if (reduced) return compact ? motion.micro : 0;
  return compact ? motion.fast : DIALOG_FADE_MS;
}

/**
 * Keeps a closing overlay mounted until its fade/slide clock elapses and drives the enter phase.
 * Opening again mid-exit cancels the exit and reverses from the current computed style.
 */
export function useOverlayPresence({ open, rendered, compact, onExited }: OverlayPresenceOptions) {
  const reduced = useReducedMotion();
  const [entered, setEntered] = useState(false);
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const exitDuration = exitDurationFor(reduced, compact);

  useEffect(() => {
    if (!rendered || !open) return undefined;
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [open, rendered]);

  useEffect(() => {
    if (!rendered || open) return undefined;
    const timeout = setTimeout(() => onExitedRef.current(), exitDuration);
    return () => clearTimeout(timeout);
  }, [open, rendered, exitDuration]);

  return { shown: open && entered, reduced };
}
