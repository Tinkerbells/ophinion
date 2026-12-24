import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import uiRules from './ui-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: true, overrideConfig: uiRules });
async function messages(file: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return result?.messages ?? [];
}
async function rejected(file: string, code: string, detail?: string) {
  const found = await messages(file, code);
  expect(found.length).toBeGreaterThan(0);
  if (detail) expect(found.some((message) => message.message.includes(detail))).toBe(true);
}
async function accepted(file: string, code: string) {
  expect(await messages(file, code)).toEqual([]);
}
const app = 'apps/app/src/screen.tsx';
const ui = 'packages/ui/src/components/ui/probe.tsx';
const env = 'packages/ui/src/environment/viewport.web.ts';
const tokens = 'packages/ui/src/tokens/palette.ts';
const layout = 'apps/app/app/_layout.tsx';

describe('UI guardrails', () => {
  it('guards controls and containers', async () => {
    await rejected(app, "import { Pressable } from 'react-native';");
    await rejected(app, "import { TextInput as Input } from 'react-native';");
    await rejected(app, "import * as RN from 'react-native';");
    await accepted(ui, "import { Pressable } from 'react-native';");
    await accepted(env, "import { Platform } from 'react-native';");
    await accepted(layout, "import { ThemeProvider } from '@ophinion/ui';");
  });
  it('guards literal colors', async () => {
    await rejected('apps/app/src/model.ts', "const x = '#fff';");
    await rejected(ui, "const x = '#123456';");
    await rejected('packages/ui/src/theme/custom.test.ts', "const x = '#fff';");
    await accepted(tokens, "const x = '#fff';");
    await rejected(ui, "const c = 'bg-red-500';");
    await rejected(ui, "const c = 'bg-[rgb(1,2,3)]';");
    await accepted(ui, "const c = 'bg-surface0 text-foreground';");
  });
  it('guards dynamic palette classes', async () => {
    await rejected(ui, 'const c = (t: string) => `bg-${t}`;');
    await rejected(ui, 'const c = (t: string) => `bg-[${t}]`;');
    await rejected(ui, "const c = (t: string) => 'text-' + t;");
    await accepted(ui, 'const c = `bg-surface0`;');
  });
  it('guards off-scale spacing', async () => {
    await rejected(ui, "const c = 'gap-7 p-[13px]';");
    await rejected(ui, 'const s = { padding: 10 };');
    await rejected(app, 'const S = () => <Stack gap={7} />;');
    await accepted(ui, "const c = 'gap-4 p-5'; const s = { padding: 16 };");
    await accepted(app, 'const S = () => <Stack gap={4} />;');
  });
  it('guards raw screen styles and responsive classes', async () => {
    await rejected(app, 'const S = () => <Button style={{ padding: 16 }} />;');
    await rejected(app, 'const S = () => <Button className="md:gap-4" />;', 'Responsive');
    await rejected(app, "import { StyleSheet } from 'react-native';");
    await rejected(app, "import { styled } from 'nativewind';");
    await accepted(app, 'const S = () => <Button>Apply</Button>;');
  });
  it('guards private UI imports', async () => {
    await rejected(app, "import { Button } from '@ophinion/ui/src/components/ui/button';");
    await rejected(app, "import { white } from '@ophinion/ui/tokens/palette';");
    await rejected(app, "import { Button } from '../../../packages/ui/src/index';");
    await accepted(
      app,
      "import { Button } from '@ophinion/ui'; import { spacing } from '@ophinion/ui/tokens';",
    );
    await accepted(app, "import { helper } from './model';");
  });
  it('guards screen platform and breakpoint forks', async () => {
    await rejected(app, "import { Platform } from 'react-native'; const w = Platform.OS;");
    await rejected(
      app,
      "import { useWindowDimensions } from 'react-native'; const w = useWindowDimensions();",
    );
    await rejected(app, 'const c = (w: number) => w < 600;');
    await rejected('apps/app/app/index.web.tsx', 'export default () => null;');
    await rejected(app, "import { P } from './panel.web';");
    await accepted(env, "import { Platform } from 'react-native'; const p = Platform.OS;");
  });
});
