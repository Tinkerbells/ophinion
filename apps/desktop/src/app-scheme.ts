/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/app-scheme.ts (privileged app scheme and SPA fallback).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CustomScheme } from 'electron';

export const APP_SCHEME = 'ophinion';
export const APP_HOST = 'app';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/**
 * Privileged custom scheme for the bundled renderer.
 *
 * `standard: true` gives the scheme stable origins and storage; `secure: true` treats the
 * origin as trustworthy; `codeCache: true` lets Chromium persist compiled V8 bytecode so the
 * renderer bundle is not re-parsed on every launch.
 */
export const APP_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: APP_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    codeCache: true,
  },
};

/**
 * Restrictive policy for the bundled export: local assets only, inline styles for React
 * Native Web's injected styles and the Expo reset, and no remote frame or object sources.
 * `'wasm-unsafe-eval'` is required for the inlined md4c Markdown parser; it permits
 * WebAssembly compilation only, not JavaScript `eval`. The daemon connection goes through
 * the preload bridge, so `connect-src 'self'` needs no loopback address.
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export interface AppProtocolHandlerOptions {
  appDistDir: string;
  fetchFile: (fileUrl: string) => Promise<Response> | Response;
}

function withCsp(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', APP_CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function notFound(): Response {
  return withCsp(
    new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }),
  );
}

/**
 * Serves `ophinion://app/...` from the bundled web export. Static files are read through
 * `fetchFile` (`net.fetch`) so Chromium receives real content types and validators.
 */
export function createAppProtocolHandler({
  appDistDir,
  fetchFile,
}: AppProtocolHandlerOptions): (request: Pick<Request, 'url'>) => Promise<Response> | Response {
  const rootDir = path.resolve(appDistDir);
  const indexFileUrl = pathToFileURL(path.join(rootDir, 'index.html')).toString();

  async function serveFile(fileUrl: string): Promise<Response> {
    try {
      return withCsp(await fetchFile(fileUrl));
    } catch {
      return notFound();
    }
  }

  return async (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return notFound();
    }
    if (
      parsed.protocol !== `${APP_SCHEME}:` ||
      parsed.hostname.toLowerCase() !== APP_HOST ||
      parsed.port.length > 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return notFound();
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return notFound();
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      return notFound();
    }

    if (decodedPath.endsWith('/index.html')) {
      const normalizedPath = decodedPath.slice(0, -'/index.html'.length) || '/';
      const encodedPath = normalizedPath
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      return withCsp(
        Response.redirect(`${APP_ORIGIN}${encodedPath}${parsed.search}${parsed.hash}`, 307),
      );
    }

    const filePath = path.resolve(rootDir, `.${decodedPath}`);
    const relativePath = path.relative(rootDir, filePath);
    if (
      relativePath === '..' ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      return notFound();
    }

    // SPA fallback: client-side routes have no file extension.
    if (!relativePath || !path.extname(relativePath)) {
      return serveFile(indexFileUrl);
    }

    return serveFile(pathToFileURL(filePath).toString());
  };
}
