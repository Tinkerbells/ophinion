/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/settings/window-state.test.ts (window-state store and clamp cases).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  clampWindowStateToWorkAreas,
  coerceWindowState,
  createWindowStateStore,
  resolveWindowBounds,
  type WindowState,
} from './window-state.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'ophinion-window-state-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('window state geometry', () => {
  it('coerces valid bounds and drops partial positions', () => {
    expect(
      coerceWindowState({ width: 1200.4, height: 800.6, x: 10.2, y: -20.7, isMaximized: true }),
    ).toEqual({ width: 1200, height: 801, x: 10, y: -21, isMaximized: true });
    expect(coerceWindowState({ width: 1200, height: 800, x: 10 })).toEqual({
      width: 1200,
      height: 800,
      isMaximized: false,
    });
    expect(coerceWindowState({ width: 120, height: 90 })).toEqual({
      width: MIN_WINDOW_WIDTH,
      height: MIN_WINDOW_HEIGHT,
      isMaximized: false,
    });
    expect(coerceWindowState({ width: Number.NaN, height: 800 })).toBeNull();
    expect(coerceWindowState(null)).toBeNull();
  });

  it('keeps bounds that fit an available display', () => {
    const state: WindowState = { x: 100, y: 80, width: 1200, height: 800, isMaximized: false };
    expect(clampWindowStateToWorkAreas(state, [{ x: 0, y: 0, width: 1920, height: 1080 }])).toEqual(
      state,
    );
  });

  it('drops a position that no longer fits any display', () => {
    const state: WindowState = { x: 5000, y: 5000, width: 1200, height: 800, isMaximized: false };
    expect(clampWindowStateToWorkAreas(state, [{ x: 0, y: 0, width: 1920, height: 1080 }])).toEqual(
      { width: 1200, height: 800, isMaximized: false },
    );
  });

  it('clamps partially visible and oversized bounds into the chosen work area', () => {
    const state: WindowState = { x: 1800, y: 900, width: 1600, height: 1200, isMaximized: true };
    expect(
      clampWindowStateToWorkAreas(state, [
        { x: 0, y: 0, width: 1440, height: 900 },
        { x: 1920, y: 0, width: 1920, height: 1080 },
      ]),
    ).toEqual({ x: 1920, y: 0, width: 1600, height: 1080, isMaximized: true });
    expect(clampWindowStateToWorkAreas(state, [{ x: 0, y: 0, width: 1440, height: 900 }])).toEqual({
      width: 1440,
      height: 900,
      isMaximized: true,
    });
    expect(
      clampWindowStateToWorkAreas(
        { x: 1300, y: 800, width: 1600, height: 1200, isMaximized: true },
        [{ x: 0, y: 0, width: 1440, height: 900 }],
      ),
    ).toEqual({ x: 0, y: 0, width: 1440, height: 900, isMaximized: true });
  });

  it('selects the display with the largest visible overlap', () => {
    const state: WindowState = { x: 5000, y: 100, width: 800, height: 600, isMaximized: false };
    expect(
      clampWindowStateToWorkAreas(state, [
        { x: 0, y: 0, width: 1440, height: 900 },
        { x: 1920, y: 0, width: 1920, height: 1080 },
      ]),
    ).toEqual({ width: 800, height: 600, isMaximized: false });
    const crossing: WindowState = { x: 1200, y: 100, width: 900, height: 600, isMaximized: false };
    expect(
      clampWindowStateToWorkAreas(crossing, [
        { x: 0, y: 0, width: 1440, height: 900 },
        { x: 1920, y: 0, width: 1920, height: 1080 },
      ]),
    ).toEqual({ x: 540, y: 100, width: 900, height: 600, isMaximized: false });
  });

  it('derives constructor bounds from saved state or defaults', () => {
    expect(resolveWindowBounds(null)).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
    });
    expect(resolveWindowBounds({ width: 1000, height: 700, isMaximized: false })).toEqual({
      width: 1000,
      height: 700,
    });
    expect(
      resolveWindowBounds({ x: 30, y: 40, width: 1000, height: 700, isMaximized: true }),
    ).toEqual({ x: 30, y: 40, width: 1000, height: 700 });
  });

  it('keeps size and drops position when display information is unavailable', () => {
    expect(
      clampWindowStateToWorkAreas({ x: 10, y: 20, width: 800, height: 600, isMaximized: true }, []),
    ).toEqual({ width: 800, height: 600, isMaximized: true });
  });
});

describe('window state store', () => {
  it('round-trips state atomically and tolerates corrupt files', async () => {
    const userDataPath = tempDir();
    const store = createWindowStateStore({ userDataPath });
    expect(await store.load()).toBeNull();

    const state: WindowState = { x: 40, y: 60, width: 1100, height: 720, isMaximized: true };
    await store.save(state);
    expect(await store.load()).toEqual(state);

    store.saveSync({ ...state, isMaximized: false });
    expect(await store.load()).toEqual({ ...state, isMaximized: false });

    writeFileSync(path.join(userDataPath, 'window-state.json'), '{not-json', 'utf8');
    expect(await store.load()).toBeNull();
  });
});
