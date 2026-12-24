import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import { spacing } from '../packages/ui/src/tokens/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LAYOUT = 'apps/app/app/_layout.tsx';
const P = '\u0000';
const relOf = (file) => relative(ROOT, file).split(sep).join('/');
// prettier-ignore
const CONTROLS = 'ActivityIndicator FlatList Modal Pressable RefreshControl SafeAreaView ScrollView SectionList Switch TextInput TouchableHighlight TouchableNativeFeedback TouchableOpacity TouchableWithoutFeedback'.split(' ');
// prettier-ignore
const SPACING_KEYS = new Set('padding paddingHorizontal paddingVertical paddingTop paddingRight paddingBottom paddingLeft paddingStart paddingEnd margin marginHorizontal marginVertical marginTop marginRight marginBottom marginLeft marginStart marginEnd gap rowGap columnGap'.split(' '));
const TOKENS = new Set(Object.keys(spacing));
const VALUES = new Set(Object.values(spacing));
// prettier-ignore
const BASE = 'px|py|pt|pr|pb|pl|ps|pe|p|mx|my|mt|mr|mb|ml|ms|me|m|gap-x|gap-y|gap|space-x|space-y|inset-x|inset-y|inset|top|right|bottom|left';
// prettier-ignore
const COLOR = 'bg|text|border(?:-[xytrblse])?|fill|stroke|ring(?:-offset)?|divide|outline|shadow|from|via|to|accent|caret|decoration|placeholder';
// prettier-ignore
const PALETTE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
const SPACE_RE = new RegExp(`^(${BASE})-(.+)$`);
const PALETTE_RE = new RegExp(
  `^(?:${COLOR})-(?:white|black|(?:${PALETTE})(?:-\\d{2,3})?)(?:\\/\\d+)?$`,
);
const LITERAL_RE = new RegExp(
  `^(?:${COLOR})-\\[(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\\(`,
);
const DYN_RE = new RegExp(`(?:${COLOR})-(?:\\[[^\\]\\s${P}]*)?${P}`);
const PREFIX_RE = new RegExp(`(?:^|[\\s:])(?:${COLOR})-\\[?$`);
const HEX_RE =
  /(?:^|[^0-9A-Za-z_-])(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3}))(?![0-9a-fA-F])/;
const VARIANT_RE =
  /^(?:sm|md|lg|xl|2xl|max-|min-|portrait|landscape|print|dark|light|compact|wide|touch|pointer|web|native|ios|android)/;
const FILE_RE = /\.(?:web|native|ios|android)\.(?:tsx?|jsx?)$/;
const utilOf = (token) => token.replace(/^.*:/, '').replace(/^[!-]+/, '');
const num = (node) =>
  node?.type === 'Literal' && typeof node.value === 'number' ? node.value : undefined;
const isVariant = (token) =>
  token
    .split(':')
    .slice(0, -1)
    .some((part) => VARIANT_RE.test(part));
const rawPalette = (util) => PALETTE_RE.test(util) || LITERAL_RE.test(util);
const offScale = (match) => match && !TOKENS.has(match[2]) && match[2] !== 'auto';
const offValue = (key, value) => SPACING_KEYS.has(key) && value !== undefined && !VALUES.has(value);
const plugin = {
  rules: {
    'ui-boundary': {
      meta: { type: 'problem', schema: [], messages: { v: '{{detail}}' } },
      create(context) {
        const rel = relOf(context.filename);
        const app = /^apps\/app\/(?:app|src)\/.*\.(?:ts|tsx)$/.test(rel);
        const ui = /^packages\/ui\/src\/.*\.(?:ts|tsx)$/.test(rel);
        const screen =
          rel !== LAYOUT && app && !(rel.startsWith('apps/app/src/') && rel.endsWith('.ts'));
        const source = (app || ui) && !rel.startsWith('packages/ui/src/tokens/');
        const spacingScope = screen || (ui && source && !rel.includes('/environment/'));
        const rep = (node, detail) => context.report({ node, messageId: 'v', data: { detail } });
        const checkText = (node, text) => {
          if (source && HEX_RE.test(text)) rep(node, 'Raw hex color is forbidden outside tokens.');
          for (const token of text.split(/\s+/).filter(Boolean)) {
            if (screen && isVariant(token)) rep(node, 'Responsive or platform class in screen.');
            const util = utilOf(token);
            if (source && rawPalette(util)) rep(node, 'Raw palette class; use semantic tokens.');
            if (spacingScope && offScale(SPACE_RE.exec(util)))
              rep(node, 'Spacing outside the spacing scale.');
          }
        };
        return {
          Program(n) {
            if (screen && FILE_RE.test(rel)) rep(n, 'Platform-specific screen file.');
          },
          Literal(n) {
            if (typeof n.value === 'string') checkText(n, n.value);
          },
          TemplateLiteral(n) {
            const text = n.quasis.map((q) => q.value.cooked ?? q.value.raw).join(P);
            if (source && n.expressions.length && DYN_RE.test(text))
              rep(n, 'Dynamic palette class.');
            checkText(n, text);
          },
          BinaryExpression(n) {
            if (!source || n.operator !== '+') return;
            if (n.left.type !== 'Literal' || typeof n.left.value !== 'string') return;
            if (n.right.type === 'Literal' && typeof n.right.value === 'string') return;
            if (PREFIX_RE.test(n.left.value)) rep(n, 'Dynamic palette class.');
          },
          Property(n) {
            if (!spacingScope) return;
            const key = n.key.name ?? n.key.value ?? '';
            if (offValue(key, num(n.value))) rep(n.value, 'Spacing value off scale.');
          },
          JSXAttribute(n) {
            if (!spacingScope || n.name.type !== 'JSXIdentifier') return;
            const key = n.name.name;
            if (!SPACING_KEYS.has(key) || n.value?.type !== 'JSXExpressionContainer') return;
            const value = num(n.value.expression);
            if (value !== undefined && !TOKENS.has(String(value)))
              rep(n.value, 'Spacing step is outside the scale.');
          },
        };
      },
    },
  },
};
// prettier-ignore
const entries = (spec, key) => spec.trim().split('\n').filter(Boolean).map((line) => { const i = line.lastIndexOf('|'); return { [key]: line.slice(0, i), message: line.slice(i + 1) }; });
const syntax = (spec) => ['error', ...entries(spec, 'selector')];
// prettier-ignore
const paths = (names, importNames, message) => names.map((name) => ({ name, importNames, message }));
// prettier-ignore
const rawControls = ['error', { paths: paths(['react-native', 'react-native-web'], CONTROLS, 'Use shared UI primitives, not raw React Native controls.') }];
// prettier-ignore
const screenPaths = [...paths(['react-native', 'react-native-web'], [...CONTROLS, 'StyleSheet'], 'Use shared UI primitives, not raw controls or StyleSheet.'), { name: 'nativewind', importNames: ['styled', 'cssInterop', 'vars', 'remapProps'], message: 'Use shared UI primitives, not styling helpers.' }];
const screenImports = [
  'error',
  {
    paths: screenPaths,
    // prettier-ignore
    patterns: entries(`^@ophinion/ui/(?!tokens$)|Import UI through @ophinion/ui or @ophinion/ui/tokens.
(?:^|/)packages/ui/|Import UI through @ophinion/ui or @ophinion/ui/tokens.
\\.(?:web|native|ios|android)(?:\\.[tj]sx?)?$|Platform imports are forbidden in screens.`, 'regex'),
  },
];
const NAMESPACE = `ImportDeclaration[source.value=/^react-native(?:-web)?$/] > ImportNamespaceSpecifier|No React Native namespace.
ImportDeclaration[source.value=/^react-native(?:-web)?$/] > ImportDefaultSpecifier|No React Native namespace.`;
const SCREEN_SYNTAX = `
JSXAttribute[name.name=/^(?:style|className)$/]|Raw styles and classes are forbidden in screens.
Identifier[name=/^(?:Platform|Dimensions|useWindowDimensions|useWindowSize|useBreakpoint|useMediaQuery|useColorScheme|useSafeAreaInsets|matchMedia)$/]|Platform and viewport decisions belong in environment providers.
MemberExpression[property.name=/^(?:innerWidth|innerHeight)$/]|Viewport reads belong in environment providers.
MemberExpression[object.name='StyleSheet']|Use design-system primitives instead of StyleSheet.
BinaryExpression[operator=/^(?:<|<=|>|>=)$/][left.value=600]|Do not branch on the 600-unit breakpoint in screens.
BinaryExpression[operator=/^(?:<|<=|>|>=)$/][right.value=600]|Do not branch on the 600-unit breakpoint in screens.`;
// prettier-ignore
export default [
  { files: ['apps/app/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}'], languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } }, plugins: { ophinion: plugin }, rules: { 'ophinion/ui-boundary': 'error' } },
  { files: ['apps/app/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}'], ignores: ['packages/ui/src/components/ui/**', 'packages/ui/src/environment/**', LAYOUT], rules: { 'no-restricted-imports': rawControls, 'no-restricted-syntax': syntax(NAMESPACE) } },
  { files: ['apps/app/app/**/*.{ts,tsx}', 'apps/app/src/**/*.tsx'], ignores: [LAYOUT], rules: { 'no-restricted-imports': screenImports, 'no-restricted-syntax': syntax(`${NAMESPACE}\n${SCREEN_SYNTAX}`) } },
];
