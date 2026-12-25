import path from 'node:path';

export const DEFAULT_DEV_SERVER_URL = 'http://localhost:8082';

export function resolveDesktopDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string,
): string {
  const raw = env.OPHINION_DATA_DIR?.trim();
  return path.resolve(raw !== undefined && raw.length > 0 ? raw : path.join(homeDir, '.ophinion'));
}

export function resolveAppDistDir(input: {
  isPackaged: boolean;
  resourcesPath: string;
  moduleDir: string;
}): string {
  if (input.isPackaged) {
    return path.join(input.resourcesPath, 'app-dist');
  }
  return path.resolve(input.moduleDir, '../../app/dist');
}

export function resolvePreloadPath(moduleDir: string): string {
  return path.join(moduleDir, 'preload.js');
}

export function resolveDevServerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OPHINION_DEV_SERVER_URL?.trim();
  const candidate = raw !== undefined && raw.length > 0 ? raw : DEFAULT_DEV_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('OPHINION_DEV_SERVER_URL must be an http(s) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OPHINION_DEV_SERVER_URL must use http or https.');
  }
  if (!parsed.hostname) {
    throw new Error('OPHINION_DEV_SERVER_URL must include a host.');
  }
  if (parsed.port.length === 0) {
    throw new Error('OPHINION_DEV_SERVER_URL must include an explicit port.');
  }
  if (parsed.port === '8081') {
    throw new Error('OPHINION_DEV_SERVER_URL must not use the default 8081 port.');
  }
  return parsed.origin;
}
