import { useLayoutEffect, useState } from 'react';
import type { ViewStyle } from 'react-native';
import { cubicBezier, type CSSStyle } from 'react-native-reanimated';
import { motion, useReducedMotion } from '../../../motion';

const ease = cubicBezier(...motion.ease);

/** Retain only the visual layer during exit. Reopening cancels removal and reverses in place. */
export function useSurfaceMotion(open: boolean, side?: 'left' | 'right') {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(open);
  const [retained, setRetained] = useState(open);
  useLayoutEffect(() => {
    if (reduced) {
      setShown(open);
      setRetained(open);
      return;
    }
    if (open) {
      setRetained(true);
      const frame = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(frame);
    }
    setShown(false);
    if (!retained) return;
    const timer = setTimeout(() => setRetained(false), motion.quick);
    return () => clearTimeout(timer);
  }, [open, reduced, retained]);

  const visible = reduced ? open : shown;
  const offset = side === 'left' ? -12 : 12;
  const duration = visible ? motion.fast : motion.quick;
  const style: CSSStyle<ViewStyle> = {
    opacity: visible ? 1 : 0,
    transform: side ? [{ translateX: visible ? 0 : offset }] : [{ scale: visible ? 1 : 0.97 }],
    transitionProperty: ['opacity', 'transform'],
    transitionDuration: reduced ? 0 : duration,
    transitionTimingFunction: ease,
  };
  return { present: open || (!reduced && retained), style };
}
