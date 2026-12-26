/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 594c54f07f3c24d1caad5cd17995a02f493e58.
 * Upstream file: packages/app/src/components/markdown/image-source.ts
 * Modifications: local path helpers kept inside the UI layer; no Paseo protocol dependency.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

function trimTrailingSeparators(value: string): string {
  if (value === '/') return '/';
  let end = value.length;
  while (end > 1 && (value[end - 1] === '/' || value[end - 1] === '\\')) end -= 1;
  const trimmed = value.slice(0, end);
  if (trimmed.length === 2 && trimmed[1] === ':') return `${trimmed}/`;
  return value.replace(/\\/g, '/');
}

function normalizePathSegments(value: string): string {
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

function isHomeRelativePath(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}

function normalizeAbsolutePath(value: string): string | null {
  const normalizedInput = trimTrailingSeparators(value.replace(/\\/g, '/'));
  if (isHomeRelativePath(normalizedInput)) {
    return `~/${normalizePathSegments(normalizedInput.slice(2))}`;
  }
  if (!isAbsolutePath(normalizedInput)) return null;
  const drivePath = /^([A-Za-z]:)\/(.*)$/.exec(normalizedInput);
  if (drivePath?.[1] !== undefined) {
    return trimTrailingSeparators(`${drivePath[1]}/${normalizePathSegments(drivePath[2] ?? '')}`);
  }
  const prefix = normalizedInput.startsWith('//') ? '//' : '/';
  return trimTrailingSeparators(
    `${prefix}${normalizePathSegments(normalizedInput.replace(/^\/+/, ''))}`,
  );
}

function parentDirectory(path: string): string | null {
  const normalized = trimTrailingSeparators(path.replace(/\\/g, '/'));
  if (!normalized) return null;
  if (normalized === '/' || /^[A-Za-z]:\/?$/.test(normalized)) {
    return normalized.endsWith('/') ? normalized : `${normalized}/`;
  }
  const index = normalized.lastIndexOf('/');
  if (index < 0) return null;
  if (index === 0) return '/';
  const parent = normalized.slice(0, index);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

function joinAbsolute(baseDirectory: string, relativePath: string): string | null {
  const directory = trimTrailingSeparators(baseDirectory.replace(/\\/g, '/'));
  if (!directory) return null;
  const relative = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return normalizeAbsolutePath(`${directory}/${relative}`);
}

function decodeRelativeSource(source: string): string {
  try {
    return decodeURIComponent(source);
  } catch {
    return source;
  }
}

function stripLocalImageQueryAndFragment(source: string): string {
  const query = source.indexOf('?');
  const hash = source.indexOf('#');
  let cut = source.length;
  if (query !== -1) cut = Math.min(cut, query);
  if (hash !== -1) cut = Math.min(cut, hash);
  return cut === source.length ? source : source.slice(0, cut);
}

export function resolveMarkdownFileDirectory(input: {
  markdownPath: string;
  workspaceRoot?: string;
}): string | null {
  const markdownPath = input.markdownPath.trim().replace(/\\/g, '/');
  if (!markdownPath) return null;
  if (isAbsolutePath(markdownPath) || isHomeRelativePath(markdownPath)) {
    const absolute = normalizeAbsolutePath(markdownPath);
    return absolute ? parentDirectory(absolute) : null;
  }
  const workspaceRoot = input.workspaceRoot?.trim();
  if (!workspaceRoot || !isAbsolutePath(workspaceRoot)) return null;
  const absoluteMarkdown = joinAbsolute(workspaceRoot, markdownPath);
  return absoluteMarkdown ? parentDirectory(absoluteMarkdown) : null;
}

export function resolveMarkdownPreviewImageSource(input: {
  source: string;
  markdownPath: string;
  workspaceRoot?: string;
}): string | null {
  const source = input.source.trim();
  if (!source) return null;
  if (/^(https?:|data:|blob:)/i.test(source)) return source;

  const pathSource = stripLocalImageQueryAndFragment(source);
  if (/^file:/i.test(pathSource)) {
    try {
      const path = decodeURIComponent(new URL(pathSource).pathname);
      return path || null;
    } catch {
      return null;
    }
  }

  const decoded = decodeRelativeSource(pathSource);
  const path = decoded.replace(/\\/g, '/');
  if (isHomeRelativePath(path) || isAbsolutePath(path)) {
    return normalizeAbsolutePath(path);
  }
  if (!path) return null;
  const directory = resolveMarkdownFileDirectory({
    markdownPath: input.markdownPath,
    workspaceRoot: input.workspaceRoot,
  });
  if (!directory) return path;
  return joinAbsolute(directory, path);
}
