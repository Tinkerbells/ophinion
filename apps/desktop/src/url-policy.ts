// Pure navigation and external-link policy used by the desktop window guards.

import { APP_HOST, APP_SCHEME } from './app-scheme.js';
import { hasControlCharacters } from './guards.js';

const EXTERNAL_PROTOCOLS: Record<string, true> = {
  'http:': true,
  'https:': true,
  'mailto:': true,
};
const MAX_URL_LENGTH = 4096;

function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_URL_LENGTH || hasControlCharacters(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

/** Stable origin key for app, http and https URLs; custom schemes never use URL.origin. */
export function normalizeOrigin(raw: unknown): string | null {
  const parsed = parseUrl(raw);
  if (!parsed) return null;
  if (parsed.protocol === `${APP_SCHEME}:`) {
    if (parsed.username.length > 0 || parsed.password.length > 0) return null;
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port.length > 0 ? `:${parsed.port}` : '';
    if (hostname === APP_HOST && port.length === 0) return `${APP_SCHEME}://${APP_HOST}`;
    return `${APP_SCHEME}://${hostname}${port}`;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return parsed.origin;
  }
  return null;
}

export interface IpcSenderInfo {
  readonly isMainFrame: boolean;
  readonly url: string | undefined;
}

/** Desktop bridge IPC is accepted only from the trusted top-level application frame. */
export function isTrustedIpcSender(sender: IpcSenderInfo, appOrigin: string): boolean {
  if (!sender.isMainFrame || sender.url === undefined) return false;
  return isSameAppOrigin(sender.url, appOrigin);
}

export function isSameAppOrigin(rawUrl: unknown, appOrigin: string): boolean {
  const urlOrigin = normalizeOrigin(rawUrl);
  const expected = normalizeOrigin(appOrigin);
  return urlOrigin !== null && expected !== null && urlOrigin === expected;
}

/** Returns a canonical external URL only for HTTP, HTTPS and mailto destinations. */
export function resolveExternalLink(rawUrl: unknown): string | null {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return null;
  const protocol = parsed.protocol.toLowerCase();
  if (EXTERNAL_PROTOCOLS[protocol] !== true) return null;
  if ((protocol === 'http:' || protocol === 'https:') && parsed.hostname.length === 0) {
    return null;
  }
  if (protocol === 'mailto:' && parsed.pathname.trim().length === 0) {
    return null;
  }
  return parsed.href;
}

export type MainFrameNavigationDecision = { allow: true } | { allow: false; openExternal?: string };

export function decideMainFrameNavigation(
  rawUrl: unknown,
  appOrigin: string,
): MainFrameNavigationDecision {
  if (isSameAppOrigin(rawUrl, appOrigin)) {
    return { allow: true };
  }
  const external = resolveExternalLink(rawUrl);
  return external === null ? { allow: false } : { allow: false, openExternal: external };
}

export interface WindowOpenDecision {
  action: 'deny';
  openExternal?: string;
}

/** In-app window opens are always denied; safe external links are handed to the system browser. */
export function decideWindowOpen(rawUrl: unknown): WindowOpenDecision {
  const external = resolveExternalLink(rawUrl);
  return external === null ? { action: 'deny' } : { action: 'deny', openExternal: external };
}

/** Subframes may only navigate to HTTP(S) or about:blank; app-scheme/file frames are blocked. */
export function shouldBlockSubframeNavigation(rawUrl: unknown): boolean {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return true;
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'http:' || protocol === 'https:') return false;
  return !(protocol === 'about:' && parsed.href === 'about:blank');
}
