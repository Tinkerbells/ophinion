/* eslint-disable sonarjs/cognitive-complexity -- upstream Paseo Markdown logic kept close to its tested form. */
/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/render-model.ts
 * Modifications: Ophinion package paths and runtime bridge naming.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { CodeFencePhase } from '../registry';

export type DiagramColorScheme = 'light' | 'dark';

export interface DiagramDimensions {
  height: number;
  width: number;
}

export interface RenderedDiagram extends DiagramDimensions {
  source: string;
  colorScheme: DiagramColorScheme;
}

export interface MermaidRenderInput {
  source: string;
  phase: CodeFencePhase;
  colorScheme: DiagramColorScheme;
  rejected: boolean;
  cached: RenderedDiagram | null;
}

export interface MermaidRenderRequest {
  revision: number;
  source: string;
  colorScheme: DiagramColorScheme;
}

export interface MermaidRenderModel {
  revision: number;
  source: string;
  phase: CodeFencePhase;
  colorScheme: DiagramColorScheme;
  status: 'pending' | 'rendered' | 'failed' | 'rejected';
  visible: RenderedDiagram | null;
}

export type MermaidRenderAction =
  | { type: 'inputChanged'; input: MermaidRenderInput }
  | {
      type: 'rendered';
      revision: number;
      source: string;
      colorScheme: DiagramColorScheme;
      dimensions: DiagramDimensions;
    }
  | { type: 'renderFailed'; revision: number };

function reduceRendered(
  state: MermaidRenderModel,
  action: Extract<MermaidRenderAction, { type: 'rendered' }>,
): MermaidRenderModel {
  if (action.colorScheme !== state.colorScheme) {
    return state;
  }
  if (action.revision !== state.revision || action.source !== state.source) {
    const isStreamingPrefix =
      state.phase === 'streaming' &&
      action.revision < state.revision &&
      state.source.startsWith(action.source);
    const isNewerPreview =
      state.visible === null || action.source.length > state.visible.source.length;
    if (!isStreamingPrefix || !isNewerPreview) {
      return state;
    }
    return {
      ...state,
      visible: {
        source: action.source,
        colorScheme: action.colorScheme,
        ...action.dimensions,
      },
    };
  }
  return {
    ...state,
    status: 'rendered',
    visible: {
      source: action.source,
      colorScheme: action.colorScheme,
      ...action.dimensions,
    },
  };
}

export function createMermaidRenderModel(input: MermaidRenderInput): MermaidRenderModel {
  if (input.rejected) {
    return {
      revision: 1,
      source: input.source,
      phase: input.phase,
      colorScheme: input.colorScheme,
      status: 'rejected',
      visible: input.phase === 'complete' ? null : input.cached,
    };
  }
  return {
    revision: 1,
    source: input.source,
    phase: input.phase,
    colorScheme: input.colorScheme,
    status: 'pending',
    visible: input.cached,
  };
}

export function reduceMermaidRenderModel(
  state: MermaidRenderModel,
  action: MermaidRenderAction,
): MermaidRenderModel {
  if (action.type === 'rendered') {
    return reduceRendered(state, action);
  }

  if (action.type === 'renderFailed') {
    if (action.revision !== state.revision) {
      return state;
    }
    return {
      ...state,
      status: 'failed',
      visible: state.phase === 'complete' ? null : state.visible,
    };
  }

  const { input } = action;
  const isSameRender = input.source === state.source && input.colorScheme === state.colorScheme;
  if (isSameRender) {
    if (input.phase === state.phase) {
      return state;
    }
    const finalFailure =
      input.phase === 'complete' && (state.status === 'failed' || state.status === 'rejected');
    return {
      ...state,
      phase: input.phase,
      visible: finalFailure ? null : state.visible,
    };
  }

  if (input.rejected) {
    return {
      revision: state.revision + 1,
      source: input.source,
      phase: input.phase,
      colorScheme: input.colorScheme,
      status: 'rejected',
      visible: input.phase === 'complete' ? null : (input.cached ?? state.visible),
    };
  }

  return {
    revision: state.revision + 1,
    source: input.source,
    phase: input.phase,
    colorScheme: input.colorScheme,
    status: 'pending',
    visible: input.cached ?? state.visible,
  };
}

export function getMermaidRenderRequest(state: MermaidRenderModel): MermaidRenderRequest | null {
  if (state.status !== 'pending') {
    return null;
  }
  return {
    revision: state.revision,
    source: state.source,
    colorScheme: state.colorScheme,
  };
}
