import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const desktopRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(desktopRoot, '../..');
const daemonEntry = path.join(repoRoot, 'packages/daemon/dist/runtime/main.js');
const cliEntry = path.join(repoRoot, 'packages/cli/dist/main.js');

if (!existsSync(daemonEntry)) {
  throw new Error(
    'Daemon build is missing at packages/daemon/dist/runtime/main.js; run `pnpm --filter @ophinion/daemon run build` first.',
  );
}
if (!existsSync(cliEntry)) {
  throw new Error(
    'CLI build is missing at packages/cli/dist/main.js; run `pnpm --filter @ophinion/cli run build` first.',
  );
}

// The daemon loads html-to-text through createRequire(import.meta.url), which esbuild cannot
// follow into a self-contained bundle. Rewrite that one call to a static import during the
// desktop daemon bundle so the packaged app needs no node_modules.
const daemonDynamicRequirePlugin = {
  name: 'daemon-html-to-text',
  setup(pluginBuild) {
    pluginBuild.onLoad(
      { filter: /packages[\\/]daemon[\\/]dist[\\/]llm[\\/]web-tools\.js$/ },
      async (args) => {
        const source = await readFile(args.path, 'utf8');
        const patched = source
          .replace(/import\s*\{\s*createRequire\s*\}\s*from\s*['"]node:module['"];\s*/u, '')
          .replace(/const\s+require\s*=\s*createRequire\(import\.meta\.url\);\s*/u, '')
          .replace(
            /const\s*\{\s*convert:\s*convertHtml\s*\}\s*=\s*require\(\s*['"]html-to-text['"]\s*\);/u,
            "import { convert as convertHtml } from 'html-to-text';",
          );
        if (patched.includes('createRequire(import.meta.url)') || patched === source) {
          throw new Error('Could not adapt daemon html-to-text loader for bundling.');
        }
        return { contents: patched, loader: 'js', resolveDir: path.dirname(args.path) };
      },
    );
  },
};

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  logLevel: 'info',
};

await Promise.all([
  build({
    ...common,
    entryPoints: [path.join(desktopRoot, 'src/main.ts')],
    outfile: path.join(desktopRoot, 'dist/main.cjs'),
    format: 'cjs',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: [path.join(desktopRoot, 'src/node-entrypoint-runner.ts')],
    outfile: path.join(desktopRoot, 'dist/daemon/node-entrypoint-runner.cjs'),
    format: 'cjs',
  }),
  build({
    ...common,
    entryPoints: [daemonEntry],
    outfile: path.join(desktopRoot, 'dist/daemon/main.mjs'),
    format: 'esm',
    plugins: [daemonDynamicRequirePlugin],
    banner: {
      js: "import { createRequire as __ophinionCreateRequire } from 'node:module'; const require = __ophinionCreateRequire(import.meta.url);",
    },
  }),
  build({
    ...common,
    entryPoints: [cliEntry],
    outfile: path.join(desktopRoot, 'dist/cli/main.mjs'),
    format: 'esm',
    banner: {
      js: "import { createRequire as __ophinionCreateRequire } from 'node:module'; const require = __ophinionCreateRequire(import.meta.url);",
    },
  }),
]);
