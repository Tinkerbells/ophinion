/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/app-scheme.test.ts (scheme handler test cases).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_CSP,
  APP_ORIGIN,
  APP_PRIVILEGED_SCHEME,
  APP_SCHEME,
  createAppProtocolHandler,
} from './app-scheme.js';

describe('app-scheme', () => {
  it('registers the ophinion scheme with standard, secure, fetch and codeCache privileges', () => {
    expect(APP_SCHEME).toBe('ophinion');
    expect(APP_ORIGIN).toBe('ophinion://app');
    expect(APP_PRIVILEGED_SCHEME).toEqual({
      scheme: 'ophinion',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        codeCache: true,
      },
    });
  });

  it('serves the SPA fallback, redirects /index.html, blocks traversal and fetches assets with CSP', async () => {
    const appDistDir = path.resolve('/ophinion-test/app-dist');
    const fetchedUrls: string[] = [];
    const handler = createAppProtocolHandler({
      appDistDir,
      fetchFile: (fileUrl) => {
        fetchedUrls.push(fileUrl);
        return new Response(`file:${fileUrl}`, { status: 200 });
      },
    });

    const wrongHost = await handler({ url: 'ophinion://settings/general' });
    expect(wrongHost.status).toBe(404);

    const wrongScheme = await handler({ url: 'https://app/index.html' });
    expect(wrongScheme.status).toBe(404);

    const wrongPort = await handler({ url: 'ophinion://app:1234/index.js' });
    expect(wrongPort.status).toBe(404);

    const wrongCredentials = await handler({ url: 'ophinion://user@app/index.js' });
    expect(wrongCredentials.status).toBe(404);

    const rootIndexRedirect = await handler({ url: 'ophinion://app/index.html?route=1#top' });
    expect(rootIndexRedirect.status).toBe(307);
    expect(rootIndexRedirect.headers.get('location')).toBe('ophinion://app/?route=1#top');
    expect(rootIndexRedirect.headers.get('content-security-policy')).toBe(APP_CSP);

    const nestedIndexRedirect = await handler({ url: 'ophinion://app/chat/index.html' });
    expect(nestedIndexRedirect.status).toBe(307);
    expect(nestedIndexRedirect.headers.get('location')).toBe('ophinion://app/chat');
    expect(nestedIndexRedirect.headers.get('content-security-policy')).toBe(APP_CSP);

    const encodedRedirect = await handler({ url: 'ophinion://app/a%3Fb/index.html' });
    expect(encodedRedirect.status).toBe(307);
    expect(encodedRedirect.headers.get('location')).toBe('ophinion://app/a%3Fb');

    const traversal = await handler({ url: 'ophinion://app/..%2Fsecret.js' });
    expect(traversal.status).toBe(404);
    expect(traversal.headers.get('content-security-policy')).toBe(APP_CSP);

    const encodedTraversal = await handler({ url: 'ophinion://app/%2e%2e%2fsecret.js' });
    expect(encodedTraversal.status).toBe(404);

    const backslashTraversal = await handler({ url: 'ophinion://app/..%5Csecret.js' });
    expect(backslashTraversal.status).toBe(404);

    const malformed = await handler({ url: 'ophinion://app/%E0%A4%A' });
    expect(malformed.status).toBe(404);

    const spaRoute = await handler({ url: 'ophinion://app/reading?session=1' });
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.headers.get('content-security-policy')).toBe(APP_CSP);
    expect(spaRoute.headers.get('x-content-type-options')).toBe('nosniff');

    const jsAsset = await handler({
      url: 'ophinion://app/_expo/static/js/web/entry-abc123.js',
    });
    expect(jsAsset.status).toBe(200);
    expect(jsAsset.headers.get('content-security-policy')).toBe(APP_CSP);

    expect(fetchedUrls).toEqual([
      pathToFileURL(path.join(appDistDir, 'index.html')).toString(),
      pathToFileURL(path.join(appDistDir, '_expo/static/js/web/entry-abc123.js')).toString(),
    ]);
  });

  it('returns not found with CSP when a static file is missing', async () => {
    const handler = createAppProtocolHandler({
      appDistDir: path.resolve('/ophinion-test/app-dist-missing'),
      fetchFile: () => {
        throw new Error('ENOENT');
      },
    });
    const response = await handler({ url: 'ophinion://app/missing.js' });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-security-policy')).toBe(APP_CSP);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('keeps the CSP restrictive', () => {
    expect(APP_CSP).toContain("default-src 'self'");
    expect(APP_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(APP_CSP).toContain("connect-src 'self'");
    expect(APP_CSP).toContain("object-src 'none'");
    expect(APP_CSP).toContain("frame-src 'none'");
    expect(APP_CSP).not.toContain("'unsafe-eval'");
    expect(APP_CSP).not.toContain('http://');
    expect(APP_CSP).not.toContain('https://');
  });
});
