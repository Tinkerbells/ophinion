import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEV_SERVER_URL,
  resolveAppDistDir,
  resolveDesktopDataDir,
  resolveDevServerUrl,
  resolvePreloadPath,
} from './paths.js';

describe('desktop paths', () => {
  it('resolves the data directory from the environment or the default home location', () => {
    expect(resolveDesktopDataDir({}, '/home/learner')).toBe(
      path.resolve('/home/learner/.ophinion'),
    );
    expect(
      resolveDesktopDataDir({ OPHINION_DATA_DIR: '  /var/lib/ophinion  ' }, '/home/learner'),
    ).toBe(path.resolve('/var/lib/ophinion'));
  });

  it('resolves packaged and development client asset locations', () => {
    expect(
      resolveAppDistDir({
        isPackaged: true,
        resourcesPath: '/opt/Ophinion/resources',
        moduleDir: '/opt/Ophinion/resources/app.asar/dist',
      }),
    ).toBe(path.join('/opt/Ophinion/resources', 'app-dist'));
    expect(
      resolveAppDistDir({
        isPackaged: false,
        resourcesPath: '/unused',
        moduleDir: '/repo/apps/desktop/dist',
      }),
    ).toBe(path.resolve('/repo/apps/app/dist'));
    expect(resolvePreloadPath('/repo/apps/desktop/dist')).toBe(
      path.join('/repo/apps/desktop/dist', 'preload.js'),
    );
  });

  it('loads the development server on an explicit non-default port', () => {
    expect(DEFAULT_DEV_SERVER_URL).toBe('http://localhost:8082');
    expect(resolveDevServerUrl({})).toBe('http://localhost:8082');
    expect(resolveDevServerUrl({ OPHINION_DEV_SERVER_URL: 'http://127.0.0.1:8084/path' })).toBe(
      'http://127.0.0.1:8084',
    );
    expect(() => resolveDevServerUrl({ OPHINION_DEV_SERVER_URL: 'http://localhost:8081' })).toThrow(
      'OPHINION_DEV_SERVER_URL must not use the default 8081 port.',
    );
    expect(() => resolveDevServerUrl({ OPHINION_DEV_SERVER_URL: 'http://localhost' })).toThrow(
      'OPHINION_DEV_SERVER_URL must include an explicit port.',
    );
    expect(() =>
      resolveDevServerUrl({ OPHINION_DEV_SERVER_URL: 'file:///tmp/index.html' }),
    ).toThrow('OPHINION_DEV_SERVER_URL must use http or https.');
  });
});
