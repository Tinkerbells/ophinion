/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream files: packages/app/src/assistant-file-links/extensions.ts and parse.ts,
 * packages/protocol/src/plugin-overview.ts.
 * Modifications: reduced to the Ophinion Markdown surface's path recognition and HTTPS
 * destination policy without forge or plugin-specific link classes.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

export const ASSISTANT_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'astro',
  'bash',
  'c',
  'cc',
  'cjs',
  'cpp',
  'cs',
  'css',
  'csv',
  'cts',
  'cxx',
  'env',
  'fish',
  'go',
  'gql',
  'gradle',
  'graphql',
  'h',
  'hpp',
  'htm',
  'html',
  'ini',
  'java',
  'js',
  'json',
  'jsonc',
  'jsx',
  'kt',
  'kts',
  'less',
  'lock',
  'lua',
  'md',
  'mdx',
  'mjs',
  'mts',
  'php',
  'proto',
  'py',
  'rb',
  'rs',
  'sass',
  'scss',
  'sh',
  'sql',
  'svelte',
  'swift',
  'toml',
  'ts',
  'tsx',
  'txt',
  'vue',
  'xml',
  'yaml',
  'yml',
  'zsh',
]);

export interface InlinePathTarget {
  readonly raw: string;
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export type AssistantFileLinkClassification =
  | { readonly kind: 'external'; readonly raw: string }
  | { readonly kind: 'directFile'; readonly target: InlinePathTarget }
  | { readonly kind: 'ambiguousFileCandidate'; readonly target: InlinePathTarget };

export interface AssistantHrefParseOptions {
  readonly workspaceRoot?: string;
  readonly decodeHref?: boolean;
  readonly explicitLink?: boolean;
}

/** Validates untrusted Markdown destinations with an absolute HTTPS allowlist. */
export function safeHttpsUrl(value: string | undefined): string | undefined {
  // URL parsers discard controls and normalize backslashes; reject those ambiguous spellings.
  // eslint-disable-next-line no-control-regex
  if (!value || !/^https:\/\/[^/?#]/i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username !== '' || url.password !== '') {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

/** Absolute http(s) destinations accepted by trusted host surfaces. */
export function safeHttpUrl(value: string): string | undefined {
  const https = safeHttpsUrl(value);
  if (https) return https;
  // eslint-disable-next-line no-control-regex
  if (!/^http:\/\/[^/?#]/i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !url.hostname || url.username || url.password) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

export function isExternalHref(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value.trim());
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

function hasKnownExtension(value: string): boolean {
  const cleaned = value.split(/[?#]/)[0] ?? value;
  const match = /\.([A-Za-z0-9]+)$/.exec(cleaned);
  return match?.[1] !== undefined && ASSISTANT_FILE_EXTENSIONS.has(match[1].toLowerCase());
}

function parseLineSuffix(value: string): { path: string; lineStart?: number; lineEnd?: number } {
  const match = /^(.*?):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(value);
  if (!match?.[1] || match[1].includes('://')) return { path: value };
  const lineStart = Number(match[2]);
  const lineEnd = match[3] === undefined ? undefined : Number(match[3]);
  if (
    !Number.isFinite(lineStart) ||
    lineStart <= 0 ||
    (lineEnd !== undefined && (!Number.isFinite(lineEnd) || lineEnd <= 0 || lineEnd < lineStart))
  ) {
    return { path: value };
  }
  return { path: match[1], lineStart, ...(lineEnd === undefined ? {} : { lineEnd }) };
}

export function normalizeInlinePathTarget(rawPath: string): InlinePathTarget | null {
  const raw = rawPath
    .trim()
    .replace(/^['"`]/, '')
    .replace(/['"`]$/, '');
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, '/');
  return { raw: rawPath, path: normalized };
}

/**
 * Classifies a Markdown destination or prose token as a workspace/host file candidate.
 * Relative paths without an extension are only file links when authored in Markdown.
 */
export function classifyAssistantFileLink(
  value: string,
  options: AssistantHrefParseOptions = {},
): AssistantFileLinkClassification | null {
  const raw = value ?? '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:https?|mailto|tel|data|blob|javascript):/i.test(trimmed)) {
    return { kind: 'external', raw };
  }
  if (/\s/.test(trimmed) && !options.explicitLink) return null;
  const decoded = options.decodeHref ? safeDecode(trimmed) : trimmed;
  const { path, lineStart, lineEnd } = parseLineSuffix(decoded);
  if (!path || path.includes('://') || path.includes('?')) return null;
  if (path.startsWith('sandbox:/')) {
    return {
      kind: 'directFile',
      target: { raw, path: path.slice('sandbox:'.length), lineStart, lineEnd },
    };
  }
  const absolute = isAbsolutePath(path) || path.startsWith('~/');
  const knownExtension = hasKnownExtension(path);
  const workspaceRelative =
    options.workspaceRoot !== undefined &&
    !path.startsWith('./') &&
    !path.startsWith('../') &&
    // A bare word is only a workspace path when authored as an explicit link.
    (options.explicitLink || path.includes('/') || knownExtension);
  if (!absolute && !(knownExtension && !/\s/.test(path)) && !workspaceRelative) return null;
  if (!options.explicitLink && !absolute && !knownExtension && !path.includes('/')) return null;
  return {
    kind: 'directFile',
    target: { raw, path, lineStart, lineEnd },
  };
}
