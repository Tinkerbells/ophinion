/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { ReactNode } from 'react';

export interface ShellDestination {
  readonly id: string;
  readonly label: string;
  readonly order?: number;
  readonly icon?: ReactNode;
  readonly href?: string;
  readonly screen: ReactNode;
  readonly context?: ReactNode;
}

export interface ShellRegistryState {
  readonly destinations: readonly ShellDestination[];
  readonly selectedId: string | null;
  readonly previousSelectedId: string | null;
  readonly contextRequested: boolean;
}

export const EMPTY_SHELL_REGISTRY: ShellRegistryState = {
  destinations: [],
  selectedId: null,
  previousSelectedId: null,
  contextRequested: false,
};

function ordered(destinations: readonly ShellDestination[]): readonly ShellDestination[] {
  return destinations
    .map((destination, index) => ({ destination, index }))
    .sort((left, right) => {
      const leftOrder = left.destination.order ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = right.destination.order ?? Number.MAX_SAFE_INTEGER;
      return leftOrder === rightOrder ? left.index - right.index : leftOrder - rightOrder;
    })
    .map(({ destination }) => destination);
}

/** Registers or replaces a destination, preserving registration order for equal orders. */
export function registerDestination(
  state: ShellRegistryState,
  destination: ShellDestination,
): ShellRegistryState {
  const existingIndex = state.destinations.findIndex((item) => item.id === destination.id);
  const destinations =
    existingIndex >= 0
      ? state.destinations.map((item, index) => (index === existingIndex ? destination : item))
      : [...state.destinations, destination];
  const next = ordered(destinations);
  const selectedId =
    state.selectedId !== null && next.some((item) => item.id === state.selectedId)
      ? state.selectedId
      : (next[0]?.id ?? null);
  return {
    destinations: next,
    selectedId,
    previousSelectedId:
      state.previousSelectedId !== null && next.some((item) => item.id === state.previousSelectedId)
        ? state.previousSelectedId
        : null,
    contextRequested: selectedId === null ? false : state.contextRequested,
  };
}

export function selectDestination(state: ShellRegistryState, id: string): ShellRegistryState {
  if (id === state.selectedId || !state.destinations.some((item) => item.id === id)) return state;
  return {
    ...state,
    selectedId: id,
    previousSelectedId: state.selectedId,
    contextRequested: false,
  };
}

export function removeDestination(state: ShellRegistryState, id: string): ShellRegistryState {
  if (!state.destinations.some((item) => item.id === id)) return state;
  const destinations = state.destinations.filter((item) => item.id !== id);
  if (state.selectedId !== id) {
    return {
      ...state,
      destinations,
      contextRequested: state.contextRequested && state.selectedId !== null,
    };
  }
  const previous =
    state.previousSelectedId !== null &&
    state.previousSelectedId !== id &&
    destinations.some((item) => item.id === state.previousSelectedId)
      ? state.previousSelectedId
      : (destinations[0]?.id ?? null);
  return {
    destinations,
    selectedId: previous,
    previousSelectedId: null,
    contextRequested: false,
  };
}

export function requestContext(state: ShellRegistryState): ShellRegistryState {
  if (state.selectedId === null || state.contextRequested) return state;
  return { ...state, contextRequested: true };
}

export function closeContext(state: ShellRegistryState): ShellRegistryState {
  if (!state.contextRequested) return state;
  return { ...state, contextRequested: false };
}
