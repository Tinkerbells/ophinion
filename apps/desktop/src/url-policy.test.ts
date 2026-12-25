import { describe, expect, it } from 'vitest';
import {
  decideMainFrameNavigation,
  decideWindowOpen,
  isSameAppOrigin,
  isTrustedIpcSender,
  normalizeOrigin,
  resolveExternalLink,
  shouldBlockSubframeNavigation,
} from './url-policy.js';

const APP_ORIGIN = 'ophinion://app';
const DEV_ORIGIN = 'http://localhost:8082';

describe('URL policy', () => {
  it('normalizes app, http and https origins', () => {
    expect(normalizeOrigin('ophinion://app/sessions/1')).toBe(APP_ORIGIN);
    expect(normalizeOrigin('ophinion://app/')).toBe(APP_ORIGIN);
    expect(normalizeOrigin('ophinion://other/')).toBe('ophinion://other');
    expect(normalizeOrigin('ophinion://app:1234/')).toBe('ophinion://app:1234');
    expect(normalizeOrigin('ophinion://user@app/')).toBeNull();
    expect(normalizeOrigin('http://localhost:8082/reading')).toBe(DEV_ORIGIN);
    expect(normalizeOrigin('https://example.com/path')).toBe('https://example.com');
    expect(normalizeOrigin('file:///tmp/index.html')).toBeNull();
    expect(normalizeOrigin('not a url')).toBeNull();
    expect(isSameAppOrigin('ophinion://app/sessions/1', APP_ORIGIN)).toBe(true);
    expect(isSameAppOrigin('ophinion://other/sessions/1', APP_ORIGIN)).toBe(false);
    expect(isSameAppOrigin('ophinion://app:1234/', APP_ORIGIN)).toBe(false);
    expect(isSameAppOrigin('http://localhost:8082/', DEV_ORIGIN)).toBe(true);
    expect(isSameAppOrigin('http://localhost:8081/', DEV_ORIGIN)).toBe(false);
  });

  it('accepts only HTTP, HTTPS and mailto external links', () => {
    expect(resolveExternalLink('https://example.com/learn?q=1')).toBe(
      'https://example.com/learn?q=1',
    );
    expect(resolveExternalLink('http://example.com')).toBe('http://example.com/');
    expect(resolveExternalLink('mailto:learner@example.com')).toBe('mailto:learner@example.com');
    expect(resolveExternalLink('file:///etc/passwd')).toBeNull();
    expect(resolveExternalLink('javascript:alert(1)')).toBeNull();
    expect(resolveExternalLink('data:text/html,hi')).toBeNull();
    expect(resolveExternalLink('ophinion://app/')).toBeNull();
    expect(resolveExternalLink('  ')).toBeNull();
    expect(resolveExternalLink('https://example.com/\n')).toBeNull();
    expect(resolveExternalLink('mailto:')).toBeNull();
  });

  it('allows only the app origin for main-frame navigation and opens safe external links', () => {
    expect(decideMainFrameNavigation('ophinion://app/reading', APP_ORIGIN)).toEqual({
      allow: true,
    });
    expect(decideMainFrameNavigation('http://localhost:8082/reading', DEV_ORIGIN)).toEqual({
      allow: true,
    });
    expect(decideMainFrameNavigation('https://example.com/docs', APP_ORIGIN)).toEqual({
      allow: false,
      openExternal: 'https://example.com/docs',
    });
    expect(decideMainFrameNavigation('mailto:learner@example.com', APP_ORIGIN)).toEqual({
      allow: false,
      openExternal: 'mailto:learner@example.com',
    });
    expect(decideMainFrameNavigation('file:///tmp/index.html', APP_ORIGIN)).toEqual({
      allow: false,
    });
    expect(decideMainFrameNavigation('javascript:alert(1)', APP_ORIGIN)).toEqual({
      allow: false,
    });
    expect(decideMainFrameNavigation('ophinion://other/page', APP_ORIGIN)).toEqual({
      allow: false,
    });
  });

  it('always denies in-app window opens and only opens safe external targets', () => {
    expect(decideWindowOpen('https://example.com')).toEqual({
      action: 'deny',
      openExternal: 'https://example.com/',
    });
    expect(decideWindowOpen('mailto:learner@example.com')).toEqual({
      action: 'deny',
      openExternal: 'mailto:learner@example.com',
    });
    expect(decideWindowOpen('about:blank')).toEqual({ action: 'deny' });
    expect(decideWindowOpen('file:///etc/passwd')).toEqual({ action: 'deny' });
    expect(decideWindowOpen('ophinion://app/')).toEqual({ action: 'deny' });
  });

  it('accepts desktop bridge IPC only from the trusted top-level frame', () => {
    expect(isTrustedIpcSender({ isMainFrame: true, url: 'ophinion://app/' }, APP_ORIGIN)).toBe(
      true,
    );
    expect(isTrustedIpcSender({ isMainFrame: false, url: 'ophinion://app/' }, APP_ORIGIN)).toBe(
      false,
    );
    expect(isTrustedIpcSender({ isMainFrame: true, url: 'https://example.com/' }, APP_ORIGIN)).toBe(
      false,
    );
    expect(isTrustedIpcSender({ isMainFrame: true, url: 'about:blank' }, APP_ORIGIN)).toBe(false);
    expect(isTrustedIpcSender({ isMainFrame: true, url: undefined }, APP_ORIGIN)).toBe(false);
    expect(isTrustedIpcSender({ isMainFrame: true, url: 'ophinion://app:1234/' }, APP_ORIGIN)).toBe(
      false,
    );
    expect(
      isTrustedIpcSender({ isMainFrame: true, url: 'http://localhost:8082/' }, DEV_ORIGIN),
    ).toBe(true);
    expect(
      isTrustedIpcSender({ isMainFrame: true, url: 'http://localhost:8081/' }, DEV_ORIGIN),
    ).toBe(false);
    expect(
      isTrustedIpcSender({ isMainFrame: true, url: 'file:///tmp/index.html' }, DEV_ORIGIN),
    ).toBe(false);
  });

  it('blocks app-scheme and file subframe navigations', () => {
    expect(shouldBlockSubframeNavigation('ophinion://app/embed')).toBe(true);
    expect(shouldBlockSubframeNavigation('file:///tmp/embed.html')).toBe(true);
    expect(shouldBlockSubframeNavigation('javascript:alert(1)')).toBe(true);
    expect(shouldBlockSubframeNavigation('not a url')).toBe(true);
    expect(shouldBlockSubframeNavigation('about:blank')).toBe(false);
    expect(shouldBlockSubframeNavigation('https://example.com/embed')).toBe(false);
    expect(shouldBlockSubframeNavigation('http://localhost:8082/embed')).toBe(false);
  });
});
