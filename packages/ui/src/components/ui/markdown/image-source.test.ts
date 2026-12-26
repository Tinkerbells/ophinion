/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/image-source.test.ts
 * Modifications: Ophinion-local path helpers; no Paseo protocol or attachment dependencies.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { describe, expect, it } from 'vitest';
import { resolveMarkdownFileDirectory, resolveMarkdownPreviewImageSource } from './image-source';

describe('resolveMarkdownFileDirectory', () => {
  it('uses the parent of an absolute markdown path', () => {
    expect(
      resolveMarkdownFileDirectory({
        markdownPath: '/Users/test/project/docs/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('/Users/test/project/docs');
  });

  it('joins a workspace-relative markdown path to the workspace root', () => {
    expect(
      resolveMarkdownFileDirectory({
        markdownPath: 'docs/星谷云/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('/Users/test/project/docs/星谷云');
  });

  it('preserves the host home directory', () => {
    expect(
      resolveMarkdownFileDirectory({
        markdownPath: '~/.paseo/plans/note.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('~/.paseo/plans');
  });
});

describe('resolveMarkdownPreviewImageSource', () => {
  it('passes through remote and data URIs', () => {
    expect(
      resolveMarkdownPreviewImageSource({
        source: 'https://example.com/image.png',
        markdownPath: 'docs/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('https://example.com/image.png');
    expect(
      resolveMarkdownPreviewImageSource({
        source: 'data:image/png;base64,abc',
        markdownPath: 'docs/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('data:image/png;base64,abc');
  });

  it('resolves sibling and parent-relative images against the markdown file', () => {
    expect(
      resolveMarkdownPreviewImageSource({
        source: './images/hero.png',
        markdownPath: 'docs/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('/Users/test/project/docs/images/hero.png');
    expect(
      resolveMarkdownPreviewImageSource({
        source: '../../data/x.png',
        markdownPath: 'docs/notes/guide.md',
        workspaceRoot: '/Users/test/project',
      }),
    ).toBe('/Users/test/project/data/x.png');
  });

  it('strips local query strings and fragments and decodes encoded names', () => {
    expect(
      resolveMarkdownPreviewImageSource({
        source: './hero%23draft%3Fv.png?v=2#preview',
        markdownPath: 'docs/guide.md',
        workspaceRoot: '/workspace',
      }),
    ).toBe('/workspace/docs/hero#draft?v.png');
  });
});
