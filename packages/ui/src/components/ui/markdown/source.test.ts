/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f49393e58.
 * Upstream file: packages/app/src/components/markdown/source.test.ts
 * Modifications: Ophinion destination/file-link policy, footnote and literal bracket adaptation.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { fromMarkdown } from 'mdast-util-from-markdown';
import { describe, expect, it } from 'vitest';
import { createMarkdownSourcePreparer, prepareMarkdownSource } from './source';

function createCountingPreparer(cacheSize?: number) {
  let parses = 0;
  const prepare = createMarkdownSourcePreparer({
    cacheSize,
    parse: (source, options) => {
      parses += 1;
      return fromMarkdown(source, options);
    },
  });
  return {
    prepare,
    parsesFor(source: string, workspaceRoot?: string, options?: Parameters<typeof prepare>[2]) {
      const before = parses;
      const rendered = prepare(source, workspaceRoot, options).render();
      return { parses: parses - before, rendered };
    },
  };
}

describe('parser fast path', () => {
  it.each(['a < b and c <= d', 'x && y & z', 'value <- next -> done', 'one\ntwo\n:-'])(
    'returns %j as written without parsing it',
    (source) => {
      const { parsesFor } = createCountingPreparer();
      expect(parsesFor(source, '/repo')).toEqual({ parses: 0, rendered: source });
    },
  );

  it('still converts real HTML and character references', () => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor('a <b>bold</b> move').rendered).toBe('a **bold** move');
    expect(parsesFor('a &amp; b &#47; c').rendered).toBe('a \\& b \\/ c');
  });

  it('separates a table from the paragraph above it', () => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor('intro\n|a|\n|-|').rendered).toBe('intro\n\n|a|\n|-|');
    expect(parsesFor('R&D\nhead\n:-').rendered).toBe('R&D\n\nhead\n:-');
  });
});

describe('prepared source cache', () => {
  it('adapts the same source once and evicts the least recently used', () => {
    const { prepare, parsesFor } = createCountingPreparer(2);
    const first = prepare('R&amp;D', '/repo');
    expect(prepare('R&amp;D', '/repo')).toBe(first);
    expect(parsesFor('R&amp;D', '/repo').parses).toBe(0);
    const a = prepare('a');
    const b = prepare('b');
    expect(prepare('a')).toBe(a);
    prepare('c');
    expect(prepare('a')).toBe(a);
    expect(prepare('b')).not.toBe(b);
  });

  it('leaves uncached streaming text out of the settled cache', () => {
    const { prepare } = createCountingPreparer(1);
    const settled = prepare('settled');
    const streaming = prepare('streaming', undefined, { cache: false });
    expect(prepare('streaming', undefined, { cache: false })).not.toBe(streaming);
    expect(prepare('settled')).toBe(settled);
  });
});

describe('literal and protected bracket syntax', () => {
  it('keeps an unresolved shortcut reference literal', () => {
    expect(prepareMarkdownSource('Token: [redacted] end').render()).toBe(
      'Token: \\[redacted\\] end',
    );
  });

  it('preserves task markers, admonitions and footnote references', () => {
    const source =
      '- [x] Done task\n- [ ] Open task\n\n> [!NOTE]\n> Callout\n\nNote[^1].\n\n[^1]: Footnote body.';
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toContain('- [x] Done task');
    expect(rendered).toContain('[!NOTE]');
    expect(rendered).toContain('Note^1^.');
    expect(rendered).toContain('1. Footnote body.');
    expect(rendered).not.toContain('[^1]:');
  });

  it('does not escape brackets inside code or math', () => {
    const source = 'Inline `[value]` and $\\theta \\in [0, 1]$ and [redacted].';
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toContain('`[value]`');
    expect(rendered).toContain('$\\theta \\in [0, 1]$');
    expect(rendered).toContain('\\[redacted\\]');
  });
});

describe('destination policy', () => {
  it('drops unsafe link and image destinations on https-only surfaces', () => {
    const source =
      '[unsafe](javascript:alert(1)) and [file](file:///tmp/a) and [ok](https://example.com/a)';
    const rendered = prepareMarkdownSource(source, undefined, { destinations: 'https' }).render();
    expect(rendered).toContain('unsafe and file and [ok](https://example.com/a)');
    expect(rendered).not.toContain('javascript:');
    expect(rendered).not.toContain('file:');
  });

  it('replaces relative images with alt text on https-only surfaces', () => {
    const source = '![Restricted](./missing.png) and ![Remote](https://example.com/a.png)';
    const rendered = prepareMarkdownSource(source, undefined, { destinations: 'https' }).render();
    expect(rendered).toContain('Restricted and ![Remote](https://example.com/a.png)');
  });

  it('recognizes web URLs and host paths but not local paths on https-only surfaces', () => {
    const matches = (regex: RegExp, text: string) =>
      Array.from(text.matchAll(regex), (match) => match[0]);
    const text = 'See https://example.com and docs/guide.md';
    const host = prepareMarkdownSource(text);
    expect(matches(host.linkRecognition.text, text)).toEqual([
      'https://example.com',
      'docs/guide.md',
    ]);
    const https = prepareMarkdownSource(text, undefined, { destinations: 'https' });
    expect(matches(https.linkRecognition.text, text)).toEqual(['https://example.com']);
  });
});
