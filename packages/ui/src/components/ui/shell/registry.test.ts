/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';
import {
  EMPTY_SHELL_REGISTRY,
  closeContext,
  registerDestination,
  removeDestination,
  requestContext,
  selectDestination,
  type ShellDestination,
} from './registry';

function destination(id: string, order?: number): ShellDestination {
  return { id, label: id, order, screen: id };
}

describe('shell destination registry', () => {
  it('keeps registration order for equal order values and chooses the first selected entry', () => {
    let state = EMPTY_SHELL_REGISTRY;
    state = registerDestination(state, destination('second', 2));
    state = registerDestination(state, destination('first', 1));
    state = registerDestination(state, destination('third', 2));
    expect(state.destinations.map((item) => item.id)).toEqual(['first', 'second', 'third']);
    expect(state.selectedId).toBe('second');
    expect(state.previousSelectedId).toBeNull();
  });

  it('selects destinations and clears context requests on navigation', () => {
    let state = registerDestination(EMPTY_SHELL_REGISTRY, destination('a'));
    state = registerDestination(state, destination('b'));
    state = requestContext(state);
    expect(state.contextRequested).toBe(true);
    state = selectDestination(state, 'b');
    expect(state).toMatchObject({
      selectedId: 'b',
      previousSelectedId: 'a',
      contextRequested: false,
    });
    expect(selectDestination(state, 'missing')).toBe(state);
    expect(selectDestination(state, 'b')).toBe(state);
  });

  it('removes non-selected entries without changing selection', () => {
    let state = registerDestination(EMPTY_SHELL_REGISTRY, destination('a'));
    state = registerDestination(state, destination('b'));
    state = selectDestination(state, 'b');
    const next = removeDestination(state, 'a');
    expect(next.selectedId).toBe('b');
    expect(next.destinations.map((item) => item.id)).toEqual(['b']);
  });

  it('falls back to the previous destination or the first remaining one', () => {
    let state = registerDestination(EMPTY_SHELL_REGISTRY, destination('a'));
    state = registerDestination(state, destination('b'));
    state = registerDestination(state, destination('c'));
    state = selectDestination(state, 'b');
    state = selectDestination(state, 'c');
    const fallback = removeDestination(state, 'c');
    expect(fallback.selectedId).toBe('b');
    const firstFallback = removeDestination(fallback, 'b');
    expect(firstFallback.selectedId).toBe('a');
    const empty = removeDestination(firstFallback, 'a');
    expect(empty).toMatchObject({
      destinations: [],
      selectedId: null,
      previousSelectedId: null,
      contextRequested: false,
    });
  });

  it('clears context request when removed or closed', () => {
    let state = registerDestination(EMPTY_SHELL_REGISTRY, destination('a'));
    state = requestContext(state);
    expect(closeContext(state).contextRequested).toBe(false);
    expect(removeDestination(state, 'a').contextRequested).toBe(false);
    expect(requestContext(EMPTY_SHELL_REGISTRY)).toBe(EMPTY_SHELL_REGISTRY);
    expect(closeContext(EMPTY_SHELL_REGISTRY)).toBe(EMPTY_SHELL_REGISTRY);
  });
});
