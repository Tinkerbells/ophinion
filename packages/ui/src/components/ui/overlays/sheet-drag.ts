/*
 * Copyright 2026 Ophinion contributors.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import {
  PanResponder,
  type GestureResponderEvent,
  type PanResponderGestureState,
} from 'react-native';

export interface SheetDragState {
  height: number;
  translateY: number;
}

interface SheetDragOptions {
  shown: boolean;
  dismissible: boolean;
  snapHeights: readonly number[];
  onClose: () => void;
}

interface ReleaseInput {
  baseHeight: number;
  dy: number;
  vy: number;
  snapHeights: readonly number[];
  snapIndex: number;
  dismissible: boolean;
}

const DISMISS_DISTANCE_RATIO = 0.3;
const DISMISS_VELOCITY = 0.6;
const SNAP_VELOCITY = 0.3;
const MIN_DRAG_SLOP = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function snapBounds(
  snapHeights: readonly number[],
  fallback: number,
): { min: number; max: number } {
  return {
    min: snapHeights[0] ?? fallback,
    max: snapHeights[snapHeights.length - 1] ?? fallback,
  };
}

function nearestSnapIndex(heights: readonly number[], value: number): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < heights.length; index += 1) {
    const distance = Math.abs((heights[index] ?? 0) - value);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  }
  return best;
}

function dragFor(baseHeight: number, dy: number, snapHeights: readonly number[]): SheetDragState {
  const { min, max } = snapBounds(snapHeights, baseHeight);
  const rawHeight = baseHeight - dy;
  return {
    height: clamp(rawHeight, min, max),
    translateY: Math.max(0, min - rawHeight),
  };
}

function snappedIndex(
  snapHeights: readonly number[],
  snapIndex: number,
  rawHeight: number,
  vy: number,
): number {
  if (snapHeights.length <= 1) return 0;
  if (vy < -SNAP_VELOCITY) return clamp(snapIndex + 1, 0, snapHeights.length - 1);
  if (vy > SNAP_VELOCITY) return clamp(snapIndex - 1, 0, snapHeights.length - 1);
  const { min, max } = snapBounds(snapHeights, rawHeight);
  return nearestSnapIndex(snapHeights, clamp(rawHeight, min, max));
}

function releaseFor({ baseHeight, dy, vy, snapHeights, snapIndex, dismissible }: ReleaseInput): {
  dismiss: boolean;
  nextIndex: number;
} {
  const { min } = snapBounds(snapHeights, baseHeight);
  const rawHeight = baseHeight - dy;
  const translateY = Math.max(0, min - rawHeight);
  // A fast downward fling only dismisses once the sheet is below its lowest detent (65%).
  const dismiss =
    dismissible &&
    translateY > 0 &&
    (translateY > baseHeight * DISMISS_DISTANCE_RATIO || vy > DISMISS_VELOCITY);
  if (dismiss) return { dismiss: true, nextIndex: snapIndex };
  return {
    dismiss: false,
    nextIndex: snappedIndex(snapHeights, snapIndex, rawHeight, vy),
  };
}

/** Pan-to-dismiss and 65/90 detent dragging for the compact sheet handle and header. */
export function useSheetDrag({ shown, dismissible, snapHeights, onClose }: SheetDragOptions) {
  const [snapIndex, setSnapIndex] = useState(0);
  const [drag, setDrag] = useState<SheetDragState | null>(null);
  const clampedIndex = clamp(snapIndex, 0, snapHeights.length - 1);
  const restingHeight = snapHeights[clampedIndex] ?? 0;
  const stateRef = useRef({
    shown,
    dismissible,
    snapHeights,
    snapIndex: clampedIndex,
    restingHeight,
  });
  stateRef.current = { shown, dismissible, snapHeights, snapIndex: clampedIndex, restingHeight };
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const baseHeightRef = useRef(restingHeight);
  const activeRef = useRef(false);

  const begin = useCallback(() => {
    const state = stateRef.current;
    if (!state.shown || !state.dismissible) return;
    activeRef.current = true;
    baseHeightRef.current = state.restingHeight;
    setDrag({ height: state.restingHeight, translateY: 0 });
  }, []);

  const move = useCallback((gesture: PanResponderGestureState) => {
    if (!activeRef.current) return;
    const state = stateRef.current;
    setDrag(dragFor(baseHeightRef.current, gesture.dy, state.snapHeights));
  }, []);

  const end = useCallback((gesture: PanResponderGestureState) => {
    if (!activeRef.current) return;
    activeRef.current = false;
    const state = stateRef.current;
    const result = releaseFor({
      baseHeight: baseHeightRef.current,
      dy: gesture.dy,
      vy: gesture.vy,
      snapHeights: state.snapHeights,
      snapIndex: state.snapIndex,
      dismissible: state.dismissible,
    });
    setDrag(null);
    if (result.dismiss) {
      onCloseRef.current();
      return;
    }
    setSnapIndex(result.nextIndex);
  }, []);

  const handlePanHandlers = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => {
          const state = stateRef.current;
          return state.shown && state.dismissible;
        },
        onMoveShouldSetPanResponder: () => false,
        onPanResponderGrant: begin,
        onPanResponderMove: (_event: GestureResponderEvent, gesture) => move(gesture),
        onPanResponderRelease: (_event: GestureResponderEvent, gesture) => end(gesture),
        onPanResponderTerminate: (_event: GestureResponderEvent, gesture) => end(gesture),
        onPanResponderTerminationRequest: () => false,
      }).panHandlers,
    [begin, end, move],
  );

  const headerPanHandlers = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_event: GestureResponderEvent, gesture) => {
          const state = stateRef.current;
          return (
            state.shown &&
            state.dismissible &&
            Math.abs(gesture.dy) > MIN_DRAG_SLOP &&
            Math.abs(gesture.dy) > Math.abs(gesture.dx)
          );
        },
        onPanResponderGrant: begin,
        onPanResponderMove: (_event: GestureResponderEvent, gesture) => move(gesture),
        onPanResponderRelease: (_event: GestureResponderEvent, gesture) => end(gesture),
        onPanResponderTerminate: (_event: GestureResponderEvent, gesture) => end(gesture),
        onPanResponderTerminationRequest: () => false,
      }).panHandlers,
    [begin, end, move],
  );

  return { drag, restingHeight, handlePanHandlers, headerPanHandlers };
}
