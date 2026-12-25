/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/settings/window-state.ts (saved geometry clamped to work areas).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from './guards.js';

export const DEFAULT_WINDOW_WIDTH = 1200;
export const DEFAULT_WINDOW_HEIGHT = 800;
export const MIN_WINDOW_WIDTH = 400;
export const MIN_WINDOW_HEIGHT = 300;

// Smallest slice of the window that must remain on a display for the saved position to count
// as reachable after the monitor layout changes.
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 80;

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

/** A display's usable area (menu bar / taskbar excluded), in DIP coordinates. */
export interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PersistedWindowStateDocument {
  version: 1;
  state: WindowState;
}

export interface WindowStateStore {
  load(): Promise<WindowState | null>;
  save(state: WindowState): Promise<void>;
  saveSync(state: WindowState): void;
}

const WINDOW_STATE_FILENAME = 'window-state.json';

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

function coerceFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

function coerceDimension(value: unknown, minimum: number): number | null {
  const rounded = coerceFiniteNumber(value);
  if (rounded === null) return null;
  return Math.max(minimum, rounded);
}

export function coerceWindowState(input: unknown): WindowState | null {
  if (!isRecord(input)) return null;

  const width = coerceDimension(input.width, MIN_WINDOW_WIDTH);
  const height = coerceDimension(input.height, MIN_WINDOW_HEIGHT);
  if (width === null || height === null) return null;

  const state: WindowState = { width, height, isMaximized: input.isMaximized === true };
  const x = coerceFiniteNumber(input.x);
  const y = coerceFiniteNumber(input.y);
  // Trust a position only when both coordinates are present.
  if (x !== null && y !== null) {
    state.x = x;
    state.y = y;
  }
  return state;
}

function serializeDocument(state: WindowState): string {
  const document: PersistedWindowStateDocument = { version: 1, state };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Adjusts saved bounds to the current display layout so the window never opens off-screen.
 * Drops the position when it is not reachable on any display and shrinks oversized windows.
 */
export function clampWindowStateToWorkAreas(
  state: WindowState,
  workAreas: readonly WorkArea[],
): WindowState {
  const primary = workAreas[0];
  if (!primary) {
    return { width: state.width, height: state.height, isMaximized: state.isMaximized };
  }

  let target: WorkArea = primary;
  const { x, y } = state;
  let positioned = false;

  if (x !== undefined && y !== undefined) {
    const requiredWidth = Math.min(MIN_VISIBLE_WIDTH, state.width);
    const requiredHeight = Math.min(MIN_VISIBLE_HEIGHT, state.height);
    let bestOverlap = 0;

    for (const workArea of workAreas) {
      const overlapWidth = Math.max(
        0,
        Math.min(x + state.width, workArea.x + workArea.width) - Math.max(x, workArea.x),
      );
      const overlapHeight = Math.max(
        0,
        Math.min(y + state.height, workArea.y + workArea.height) - Math.max(y, workArea.y),
      );
      const overlap = overlapWidth * overlapHeight;
      const visibleEnough = overlapWidth >= requiredWidth && overlapHeight >= requiredHeight;
      if (visibleEnough && overlap > bestOverlap) {
        bestOverlap = overlap;
        target = workArea;
        positioned = true;
      }
    }
  }

  const width = Math.min(Math.max(state.width, MIN_WINDOW_WIDTH), target.width);
  const height = Math.min(Math.max(state.height, MIN_WINDOW_HEIGHT), target.height);

  if (positioned && x !== undefined && y !== undefined) {
    const clampedX = Math.min(Math.max(x, target.x), target.x + target.width - width);
    const clampedY = Math.min(Math.max(y, target.y), target.y + target.height - height);
    return { x: clampedX, y: clampedY, width, height, isMaximized: state.isMaximized };
  }
  return { width, height, isMaximized: state.isMaximized };
}

/** Constructor bounds from a restored state; x/y are set only when both were saved. */
export function resolveWindowBounds(state: WindowState | null): {
  width: number;
  height: number;
  x?: number;
  y?: number;
} {
  const width = state?.width ?? DEFAULT_WINDOW_WIDTH;
  const height = state?.height ?? DEFAULT_WINDOW_HEIGHT;
  if (state?.x !== undefined && state?.y !== undefined) {
    return { width, height, x: state.x, y: state.y };
  }
  return { width, height };
}

export function createWindowStateStore({
  userDataPath,
}: {
  userDataPath: string;
}): WindowStateStore {
  const filePath = path.join(userDataPath, WINDOW_STATE_FILENAME);
  let persistQueue: Promise<void> = Promise.resolve();
  let finalized = false;

  function tempFilePath(): string {
    return `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  }

  return {
    async load(): Promise<WindowState | null> {
      let raw: string;
      try {
        raw = await readFile(filePath, 'utf8');
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') return null;
        throw error;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
      }

      if (!isRecord(parsed)) return null;
      return coerceWindowState(parsed.state);
    },

    async save(state: WindowState): Promise<void> {
      const contents = serializeDocument(state);
      async function write(): Promise<void> {
        if (finalized) return;
        await mkdir(userDataPath, { recursive: true });
        const tempPath = tempFilePath();
        await writeFile(tempPath, contents, 'utf8');
        if (finalized) {
          await unlink(tempPath).catch(() => undefined);
          return;
        }
        await rename(tempPath, filePath);
      }
      const queued = persistQueue.then(write, write);
      persistQueue = queued.catch(() => undefined);
      await queued;
    },

    saveSync(state: WindowState): void {
      finalized = true;
      const contents = serializeDocument(state);
      mkdirSync(userDataPath, { recursive: true });
      const tempPath = tempFilePath();
      writeFileSync(tempPath, contents, 'utf8');
      renameSync(tempPath, filePath);
    },
  };
}
