import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import asar from '@electron/asar';
import ts from 'typescript';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const appDistDir = path.join(repoRoot, 'apps/app/dist');
const releaseDir = path.join(desktopRoot, 'release');
const requireDesktop = process.argv.includes('--desktop');

const failures = [];
const notes = [];

function check(condition, message) {
  if (!condition) failures.push(message);
}

function note(message) {
  notes.push(message);
  console.log(`ok: ${message}`);
}

async function listFiles(root) {
  const files = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  if (existsSync(root)) await walk(root);
  return files;
}

const FORBIDDEN_ENTRY = [/(^|\/)[^/]*storylite[^/]*$/i, /\.map$/i, /\.test\.[^/]+$/i];
const FORBIDDEN_SEGMENT = /(^|\/)(stories|previews?|fixtures?)(\/|\.|$)/i;
const CONTENT_CHECKS = [
  { pattern: /storylite/i, label: 'StoryLite reference' },
  { pattern: /\/\/[#@]\s*sourceMappingURL=/, label: 'source map reference' },
];
// The exported renderer never talks to the daemon token environment; the desktop main and daemon
// bundles legitimately mention the variable name to clear/read it, so the name is only forbidden
// in the client export. Embedded literal secrets are checked everywhere.
const CLIENT_ONLY_CHECKS = [
  { pattern: /OPHINION_DAEMON_TOKEN/, label: 'embedded daemon token environment variable' },
];
const EMBEDDED_TOKEN_PATTERN = /(^|[^A-Za-z_])token\s*[:=]\s*['"][A-Za-z0-9+/=_-]{32,}['"]/u;

function isForbiddenEntry(relative) {
  return (
    FORBIDDEN_ENTRY.some((pattern) => pattern.test(relative)) || FORBIDDEN_SEGMENT.test(relative)
  );
}

function checkContent(label, relative, content, { clientChecks = false } = {}) {
  for (const { pattern, label: forbiddenLabel } of CONTENT_CHECKS) {
    check(!pattern.test(content), `${label}: ${relative} contains ${forbiddenLabel}`);
  }
  if (clientChecks) {
    for (const { pattern, label: forbiddenLabel } of CLIENT_ONLY_CHECKS) {
      check(!pattern.test(content), `${label}: ${relative} contains ${forbiddenLabel}`);
    }
  }
  check(
    !EMBEDDED_TOKEN_PATTERN.test(content),
    `${label}: ${relative} appears to contain an embedded token`,
  );
}

async function inspectTree(root, label, { skipContentPrefixes = [], clientChecks = false } = {}) {
  const files = await listFiles(root);
  check(files.length > 0, `${label}: no files found at ${root}`);
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    check(!isForbiddenEntry(relative), `${label}: forbidden entry ${relative}`);
    if (skipContentPrefixes.some((prefix) => relative.startsWith(prefix))) continue;
    if (!/\.(?:js|mjs|cjs|html|css|json|txt)$/i.test(relative)) continue;
    checkContent(label, relative, await readFile(file, 'utf8'), { clientChecks });
  }
  note(`${label}: scanned ${files.length} files for forbidden entries and embedded secrets`);
  return files;
}

function contentTypeFor(filePath) {
  switch (path.extname(filePath)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

async function loadProtocolHandler() {
  const source = await readFile(path.join(desktopRoot, 'src/app-scheme.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: false,
    },
    fileName: 'app-scheme.ts',
  }).outputText;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`;
  return import(moduleUrl);
}

async function verifyServedEntry(scriptSrc, indexHtml) {
  const { createAppProtocolHandler, APP_CSP } = await loadProtocolHandler();
  const fetchFile = async (fileUrl) => {
    const filePath = fileURLToPath(fileUrl);
    return new Response(await readFile(filePath), {
      status: 200,
      headers: { 'Content-Type': contentTypeFor(filePath) },
    });
  };
  const handler = createAppProtocolHandler({ appDistDir, fetchFile });

  const rootResponse = await handler({ url: 'ophinion://app/' });
  check(rootResponse.status === 200, 'app scheme did not serve /');
  check(
    rootResponse.headers.get('content-security-policy') === APP_CSP,
    'app scheme CSP missing on /',
  );

  const entryResponse = await handler({ url: `ophinion://app${scriptSrc}` });
  check(entryResponse.status === 200, `app scheme did not serve client entry ${scriptSrc}`);
  const entryBytes = new Uint8Array(await entryResponse.arrayBuffer());
  check(entryBytes.byteLength > 0, 'client entry asset is empty');

  const routeResponse = await handler({ url: 'ophinion://app/reading/session-1' });
  check(routeResponse.status === 200, 'app scheme did not serve SPA route fallback');
  check((await routeResponse.text()) === indexHtml, 'SPA fallback did not return index.html');

  const redirect = await handler({ url: 'ophinion://app/index.html' });
  check(redirect.status === 307, 'app scheme did not redirect /index.html');

  const traversal = await handler({ url: 'ophinion://app/..%2Fpackage.json' });
  check(traversal.status === 404, 'app scheme did not reject path traversal');
}

async function verifyProductionExport() {
  check(existsSync(appDistDir), `web export missing at ${appDistDir}; run pnpm run export:web`);
  if (!existsSync(appDistDir)) return;

  const indexHtmlPath = path.join(appDistDir, 'index.html');
  check(existsSync(indexHtmlPath), 'web export has no index.html');
  const indexHtml = await readFile(indexHtmlPath, 'utf8');
  check(
    !/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml),
    'web export index.html contains an inline script blocked by the app CSP',
  );
  const scriptSrc = indexHtml.match(/<script[^>]+src="([^"]+)"/)?.[1];
  check(
    scriptSrc !== undefined && scriptSrc.startsWith('/') && scriptSrc.endsWith('.js'),
    'web export index.html has no client entry script',
  );
  if (scriptSrc === undefined) return;

  await verifyServedEntry(scriptSrc, indexHtml);
  note(`production web export serves client entry ${scriptSrc} under ophinion://app`);
  await inspectTree(appDistDir, 'production web export', {
    skipContentPrefixes: ['native/'],
    clientChecks: true,
  });
}

function inspectAsar(asarPath) {
  check(existsSync(asarPath), 'desktop artifact has no app.asar');
  if (!existsSync(asarPath)) return;

  const entries = asar.listPackage(asarPath).map((entry) => entry.replace(/^\//u, ''));
  for (const required of [
    'dist/main.cjs',
    'dist/preload.js',
    'dist/daemon/main.mjs',
    'dist/daemon/node-entrypoint-runner.cjs',
  ]) {
    check(entries.includes(required), `desktop asar missing ${required}`);
  }
  for (const entry of entries) {
    check(!isForbiddenEntry(entry), `desktop asar: forbidden entry ${entry}`);
    check(!/(^|\/)token$/.test(entry), `desktop asar: token file ${entry}`);
  }

  const mainSource = asar.extractFile(asarPath, 'dist/main.cjs').toString('utf8');
  checkContent('desktop main bundle', 'dist/main.cjs', mainSource);
  const preloadSource = asar.extractFile(asarPath, 'dist/preload.js').toString('utf8');
  const requires = [...preloadSource.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(
    (match) => match[1],
  );
  check(
    requires.length === 1 && requires[0] === 'electron',
    `desktop preload runtime imports are not only electron: ${requires.join(', ')}`,
  );
  note(`desktop asar contains ${entries.length} entries and a single-electron-import preload`);
}

async function inspectDesktopResources(linuxDir) {
  const resourcesDir = path.join(linuxDir, 'resources');
  const appDistResource = path.join(resourcesDir, 'app-dist');
  check(existsSync(appDistResource), 'desktop artifact has no app-dist resource');
  check(
    existsSync(
      path.join(resourcesDir, 'app.asar.unpacked', 'dist/daemon/node-entrypoint-runner.cjs'),
    ),
    'desktop artifact has no unpacked daemon runner',
  );
  check(existsSync(path.join(resourcesDir, 'icon.png')), 'desktop artifact has no icon.png');

  if (existsSync(appDistResource)) {
    check(
      !existsSync(path.join(appDistResource, 'native')),
      'desktop app-dist includes native export files',
    );
    await inspectTree(appDistResource, 'desktop app-dist', { clientChecks: true });
  }

  for (const file of await listFiles(resourcesDir)) {
    if (file.startsWith(path.join(resourcesDir, 'app-dist'))) continue;
    const basename = path.basename(file);
    check(
      basename !== 'token' && basename !== 'instance.json',
      `desktop resources contain ${basename}`,
    );
  }
}

async function verifyDesktopArtifact() {
  const linuxDir = path.join(releaseDir, 'linux-unpacked');
  if (!existsSync(linuxDir)) {
    if (requireDesktop) failures.push(`desktop Linux artifact missing at ${linuxDir}`);
    else note('desktop artifact not built; skipping package inspection');
    return;
  }

  inspectAsar(path.join(linuxDir, 'resources', 'app.asar'));
  await inspectDesktopResources(linuxDir);
  note(
    'desktop Linux artifact contains the bundled client, daemon bundle, unpacked runner and icons',
  );
}

await verifyProductionExport();
await verifyDesktopArtifact();

if (notes.length === 0) {
  console.error('artifact verification produced no checks');
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exitCode = 1;
} else {
  console.log('all desktop artifact checks passed');
}
