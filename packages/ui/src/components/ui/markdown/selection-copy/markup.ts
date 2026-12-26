/* eslint-disable sonarjs/super-linear-regex -- upstream Paseo Markdown logic kept close to its tested form. */
/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/assistant-selection-copy/markup.ts
 * Modifications: Ophinion package paths, branding attributes and workspace selection hooks.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

export const MARKDOWN_COPY_TAG_ATTRIBUTE = 'data-ophinion-markdown-tag';
export const MARKDOWN_COPY_IGNORE_ATTRIBUTE = 'data-ophinion-markdown-ignore';
export const MARKDOWN_COPY_LIST_MARKER_ATTRIBUTE = 'data-ophinion-markdown-list-marker';
export const MARKDOWN_COPY_UNWRAP_ATTRIBUTE = 'data-ophinion-markdown-unwrap';
/** A link Paseo recognized in the reply text, as opposed to one the Markdown wrote. */
export const MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE = 'data-ophinion-markdown-recognized-link';
/** Preserves a link's Markdown title for selection copy while omitting native `title` tooltips. */
export const MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE = 'data-ophinion-markdown-link-title';
export const MARKDOWN_COPY_LIST_START_ATTRIBUTE = 'data-ophinion-markdown-list-start';
export const MARKDOWN_COPY_LANGUAGE_ATTRIBUTE = 'data-ophinion-markdown-language';
export const MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE = 'data-ophinion-markdown-fence-source';
export const MARKDOWN_COPY_ALIGN_ATTRIBUTE = 'data-ophinion-markdown-align';
export const MARKDOWN_COPY_SRC_ATTRIBUTE = 'data-ophinion-markdown-src';
export const MARKDOWN_COPY_ALT_ATTRIBUTE = 'data-ophinion-markdown-alt';
/** Set by the Markdown library's web admonition renderer on the box and on its generated title. */
export const MARKDOWN_ADMONITION_TYPE_ATTRIBUTE = 'data-enrm-admonition-type';
export const MARKDOWN_ADMONITION_TITLE_ATTRIBUTE = 'data-enrm-admonition-title';
/** Set by the Markdown library's web KaTeX renderer on rendered math elements. */
export const MARKDOWN_MATH_SOURCE_ATTRIBUTE = 'data-math-source';
export const MARKDOWN_MATH_DISPLAY_ATTRIBUTE = 'data-display';
export const KATEX_MATHML_SELECTOR = '.katex-mathml, annotation, annotation-xml';

/**
 * Trailing line breaks, with any indentation that followed the last one.
 *
 * Both ways of copying code strip these, for the same reason: pasting a trailing
 * newline into a terminal runs the last line. A fence body always ends in one, and
 * ends in several when the author left blank lines before the closing fence; a
 * selection picks one up whenever it overshoots the end of a rendered line.
 */
export const TRAILING_CODE_LINE_BREAKS = /(\r?\n[ \t]*)+$/;

export const markdownCopyDataSet = {
  code: { ophinionMarkdownTag: 'code' },
  pre: { ophinionMarkdownTag: 'pre' },
  ignore: { ophinionMarkdownIgnore: 'true' },
} as const;

export function markdownCopyCodeBlockDataSet(language: string | null | undefined) {
  const fenceLanguage = language?.trim().split(/\s+/)[0];
  return {
    ...markdownCopyDataSet.pre,
    ...(fenceLanguage ? { ophinionMarkdownLanguage: fenceLanguage } : {}),
  } as const;
}

export const MARKDOWN_COPY_IMAGE_SOURCES_ATTRIBUTE = 'data-ophinion-markdown-image-sources';
export function markdownCopyImageSourcesDataSet(sources: Record<string, string>) {
  return { ophinionMarkdownImageSources: JSON.stringify(sources) };
}
