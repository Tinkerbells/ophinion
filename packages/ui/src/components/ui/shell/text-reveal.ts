/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Upstream file: packages/app/src/agent-stream/text-reveal.ts
 * Modifications: Ophinion grapheme-safe trimming loop and markdown-aware closing-fence
 * withholding restored from Paseo for rendered streaming Markdown; reduced-motion and
 * no-rAF paths still paint arrived text whole.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { createMarkdownParser } from '../markdown/utils/markdown-parser';

/**
 * Paced reveal for streaming assistant text.
 *
 * Deltas arrive lumpy: the daemon coalesces one message per 60ms window, carrying however many
 * characters the model happened to produce in that window. Painting each delta as it lands makes
 * the size of those lumps visible. Arrival changes the target and the reveal rate is derived from
 * the backlog instead: a burst catches up faster without jumping.
 *
 * The store keeps the full text. Only the rendered slice is paced, so copy, selection and scroll
 * geometry stay consistent with what is on screen. Everything here is pure; the React hook adds
 * only the frame clock and reduced-motion gate.
 */

/** Backlog is drained over this horizon. */
export const TEXT_REVEAL_HORIZON_MS = 150;

/** Reveal at most once per 60Hz frame, even on high-refresh displays. */
export const TEXT_REVEAL_FRAME_INTERVAL_MS = 1000 / 60;

// Clamp elapsed time so a backgrounded tab does not produce a wild step in one frame.
const MAX_ELAPSED_MS = 250;

/**
 * Characters to reveal on this frame. Proportional to the backlog, with a one-character floor so
 * the tail always finishes.
 */
export function computeRevealStep(input: {
  backlog: number;
  elapsedMs: number;
  horizonMs?: number;
}): number {
  const { backlog } = input;
  if (backlog <= 0) {
    return 0;
  }

  const horizonMs = input.horizonMs ?? TEXT_REVEAL_HORIZON_MS;
  if (horizonMs <= 0) {
    return backlog;
  }

  const elapsedMs = Math.min(Math.max(input.elapsedMs, 0), MAX_ELAPSED_MS);
  if (elapsedMs <= 0) {
    return 0;
  }
  if (elapsedMs >= horizonMs) {
    return backlog;
  }

  const step = Math.ceil((backlog * elapsedMs) / horizonMs);
  return Math.min(backlog, Math.max(1, step));
}

const ZERO_WIDTH_JOINER = 0x200d;

const graphemeSegmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** Pacing needs a conformant grapheme segmenter; otherwise paint each arrival whole. */
export function isTextRevealPacingSupported(): boolean {
  return graphemeSegmenter !== null;
}

/**
 * Pull a cut index back to a safe graphme boundary so a cluster never renders in pieces while
 * streaming. This only moves the rendered boundary; the reveal counter stays monotonic.
 */
export function clampToSafeRevealBoundary(text: string, index: number): number {
  if (index <= 0) {
    return 0;
  }
  if (index >= text.length) {
    return text.length;
  }

  const segment = graphemeSegmenter?.segment(text).containing(index);
  return segment?.index ?? 0;
}

export interface TextRevealFrame {
  elapsedMs: number;
  frameAtMs: number;
}

/** Keep reveal commits at 60Hz while carrying timing remainder forward. */
export function nextTextRevealFrame(
  previousFrameAtMs: number | null,
  timestampMs: number,
): TextRevealFrame | null {
  const elapsedMs =
    previousFrameAtMs === null ? TEXT_REVEAL_FRAME_INTERVAL_MS : timestampMs - previousFrameAtMs;
  if (elapsedMs < TEXT_REVEAL_FRAME_INTERVAL_MS) {
    return null;
  }
  return {
    elapsedMs,
    frameAtMs: timestampMs - (elapsedMs % TEXT_REVEAL_FRAME_INTERVAL_MS),
  };
}

export interface TextRevealState {
  /** The full arrived text. */
  readonly target: string;
  /** How much of it has been released. Monotonic within a segment. */
  readonly revealed: number;
}

/**
 * First sight of a text is revealed whole. Only growth is paced, so history, remounts and
 * already-complete messages render complete on first paint.
 */
export function beginTextReveal(text: string): TextRevealState {
  return { target: text, revealed: text.length };
}

/** Point the reveal at newly arrived text without changing how much is shown. */
export function retargetTextReveal(state: TextRevealState, text: string): TextRevealState {
  if (state.target === text) {
    return state;
  }
  // An empty target becoming non-empty is the first sight of this answer's text.
  if (state.target.length === 0) {
    return beginTextReveal(text);
  }
  // A different prefix means a new segment or message, which starts whole.
  if (!text.startsWith(state.target)) {
    return beginTextReveal(text);
  }
  return { target: text, revealed: Math.min(state.revealed, text.length) };
}

/** Release one frame's worth of characters. */
export function advanceTextReveal(
  state: TextRevealState,
  elapsedMs: number,
  horizonMs?: number,
): TextRevealState {
  const step = computeRevealStep({
    backlog: state.target.length - state.revealed,
    elapsedMs,
    ...(horizonMs !== undefined ? { horizonMs } : {}),
  });
  if (step <= 0) {
    return state;
  }
  return { target: state.target, revealed: Math.min(state.target.length, state.revealed + step) };
}

/** Release everything, for when the turn ends or reduced motion is requested. */
export function completeTextReveal(state: TextRevealState): TextRevealState {
  if (state.revealed >= state.target.length) {
    return state;
  }
  return { target: state.target, revealed: state.target.length };
}

export function isTextRevealSettled(state: TextRevealState): boolean {
  return state.revealed >= state.target.length;
}

// Only parse block context when the current line can still become a closer.
const UNFINISHED_FENCE_RUN = /^ {0,3}(`+|~+)$/;
const fenceParser = createMarkdownParser({ linkify: false }).disable('inline');

/**
 * Hold back the closing fence of a code block while it is still being typed.
 * Inside an open fence, a last line holding fewer markers than its opener is code
 * until the closing fence arrives, so painting it would add a line that vanishes
 * a frame later.
 */
export function withholdPartialClosingFence(text: string): string {
  const lineStart = text.lastIndexOf('\n') + 1;
  if (lineStart === 0) return text;
  const run = UNFINISHED_FENCE_RUN.exec(text.slice(lineStart))?.[1];
  if (!run) return text;
  const lastLine = text.split('\n').length - 1;
  const open = fenceParser
    .parse(text, {})
    .findLast(
      (token) =>
        token.type === 'fence' &&
        token.map !== null &&
        token.map[0] < lastLine &&
        token.map[1] === lastLine + 1,
    );
  if (!open || open.markup[0] !== run[0] || run.length >= open.markup.length) return text;
  return text.slice(0, lineStart);
}

function countTrailingRegionalIndicators(text: string): number {
  let count = 0;
  let cursor = text.length;
  while (cursor >= 2) {
    const codePoint = text.codePointAt(cursor - 2);
    if (codePoint === undefined || codePoint < 0x1f1e6 || codePoint > 0x1f1ff) {
      break;
    }
    count += 1;
    cursor -= 2;
  }
  return count;
}

/** Withhold a trailing fragment that is certainly waiting on the rest of its cluster. */
function trimIncompleteTrailingCluster(text: string): string {
  let trimmed = text;
  while (trimmed.length > 0) {
    const lastUnit = trimmed.charCodeAt(trimmed.length - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (lastUnit === ZERO_WIDTH_JOINER) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (countTrailingRegionalIndicators(trimmed) % 2 === 1) {
      trimmed = trimmed.slice(0, -2);
      continue;
    }
    break;
  }
  return trimmed;
}

/**
 * What should actually be painted this frame. While streaming, a trailing fragment waits for the
 * rest of its cluster; once the turn ends everything received is painted.
 */
export function visibleRevealedText(
  state: TextRevealState,
  options?: { streaming?: boolean },
): string {
  if (options?.streaming === false) {
    return state.target;
  }
  if (state.revealed >= state.target.length) {
    return options?.streaming
      ? withholdPartialClosingFence(trimIncompleteTrailingCluster(state.target))
      : state.target;
  }
  // More text is already here, so a partial fence at the cut is certainly unfinished.
  return withholdPartialClosingFence(
    trimIncompleteTrailingCluster(
      state.target.slice(0, clampToSafeRevealBoundary(state.target, state.revealed)),
    ),
  );
}
