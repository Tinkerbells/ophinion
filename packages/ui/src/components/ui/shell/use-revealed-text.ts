/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream file: packages/app/src/hooks/use-revealed-text.ts
 * Modifications: Markdown-aware closing-fence withholding is restored while keeping Ophinion's
 * whole-first-sight, grapheme-safe clamping, reduced-motion and no-requestAnimationFrame behavior.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useEffect, useRef, useState } from 'react';

import { useReducedMotion } from '../../../motion';
import {
  advanceTextReveal,
  beginTextReveal,
  completeTextReveal,
  isTextRevealPacingSupported,
  isTextRevealSettled,
  nextTextRevealFrame,
  retargetTextReveal,
  visibleRevealedText,
  withholdPartialClosingFence,
  type TextRevealState,
} from './text-reveal';

export type TextRevealPhase = 'streaming' | 'complete';

/**
 * Binds the pure paced reveal policy to a frame clock. Only arrived text is ever painted:
 * first sight and non-streaming phases render whole, growth during streaming is paced from the
 * backlog, and reduced motion or environments without requestAnimationFrame paint arrivals whole.
 */
export function useRevealedText(text: string, phase: TextRevealPhase): string {
  const reducedMotion = useReducedMotion();
  const canPace =
    !reducedMotion && isTextRevealPacingSupported() && typeof requestAnimationFrame === 'function';
  const stateRef = useRef<TextRevealState>(beginTextReveal(text));
  const [, forceRender] = useState(0);
  const frameRef = useRef<number | null>(null);
  const lastFrameAtRef = useRef<number | null>(null);

  stateRef.current = retargetTextReveal(stateRef.current, text);

  useEffect(() => {
    const settle = () => {
      lastFrameAtRef.current = null;
      const next = completeTextReveal(stateRef.current);
      if (next !== stateRef.current) {
        stateRef.current = next;
        forceRender((tick) => tick + 1);
      }
    };

    if (!canPace || phase !== 'streaming') {
      settle();
      return undefined;
    }
    if (isTextRevealSettled(stateRef.current)) {
      lastFrameAtRef.current = null;
      return undefined;
    }

    const tick = (timestamp: number) => {
      frameRef.current = null;
      const frame = nextTextRevealFrame(lastFrameAtRef.current, timestamp);
      if (frame === null) {
        frameRef.current = requestAnimationFrame(tick);
        return;
      }
      lastFrameAtRef.current = frame.frameAtMs;

      const next = advanceTextReveal(stateRef.current, frame.elapsedMs);
      if (next !== stateRef.current) {
        stateRef.current = next;
        forceRender((count) => count + 1);
      }
      if (!isTextRevealSettled(stateRef.current)) {
        frameRef.current = requestAnimationFrame(tick);
      }
    };

    frameRef.current = requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [text, canPace, phase]);

  if (!canPace) {
    return phase === 'streaming' ? withholdPartialClosingFence(text) : text;
  }
  if (phase !== 'streaming') {
    stateRef.current = completeTextReveal(stateRef.current);
    return text;
  }
  return visibleRevealedText(stateRef.current, { streaming: true });
}
