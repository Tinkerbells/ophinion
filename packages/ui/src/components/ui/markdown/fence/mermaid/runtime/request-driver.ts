/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/fence/mermaid/runtime/request-driver.ts
 * Modifications: Ophinion package paths and runtime bridge naming.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import type { MermaidRenderRequest } from '../render-model';

function isCompletedLineCandidate(source: string): boolean {
  return source.endsWith('\n') && source.trim().includes('\n');
}

export class MermaidRuntimeRequestDriver {
  private readyState = false;
  private renderedOnce = false;
  private inFlight: MermaidRenderRequest | null = null;
  private queued: MermaidRenderRequest[] = [];

  update(request: MermaidRenderRequest | null): MermaidRenderRequest | null {
    if (!request || this.hasRevision(request.revision)) {
      return null;
    }
    if (this.renderedOnce) {
      this.queued = [request];
    } else {
      const lastIndex = this.queued.length - 1;
      const last = this.queued[lastIndex];
      if (last && !isCompletedLineCandidate(last.source)) {
        this.queued[lastIndex] = request;
      } else {
        this.queued.push(request);
      }
    }
    return this.takeNext();
  }

  ready(): MermaidRenderRequest | null {
    // A replacement document cannot settle the previous document’s render.
    if (this.inFlight) {
      this.inFlight = this.queued.at(-1) ?? this.inFlight;
      this.queued = [];
      return this.inFlight;
    }
    this.readyState = true;
    return this.takeNext();
  }

  settled(revision: number, rendered: boolean): MermaidRenderRequest | null {
    if (this.inFlight?.revision !== revision) {
      return null;
    }
    this.inFlight = null;
    if (rendered) {
      this.renderedOnce = true;
      const latest = this.queued.at(-1);
      this.queued = latest ? [latest] : [];
    }
    return this.takeNext();
  }

  private hasRevision(revision: number): boolean {
    return (
      this.inFlight?.revision === revision ||
      this.queued.some((request) => request.revision === revision)
    );
  }

  private takeNext(): MermaidRenderRequest | null {
    if (!this.readyState || this.inFlight || this.queued.length === 0) {
      return null;
    }
    this.inFlight = this.queued.shift() ?? null;
    return this.inFlight;
  }
}
