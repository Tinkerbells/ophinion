import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import uiRules from './tooling/ui-rules.mjs';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/.expo/**',
      '**/web-build/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/dist-storylite/**',
      '**/release/**',
      '.agents/**',
      '.claude/**',
      // Vendored upstream packages and generated runtime bundles keep their own formatting.
      'packages/react-native-enriched-markdown/**',
      'packages/highlight/**',
      'packages/ui/src/components/ui/markdown/fence/mermaid/runtime/html.gen.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  sonarjs.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['apps/app/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  { files: ['apps/app/*.cjs'], rules: { '@typescript-eslint/no-require-imports': 'off' } },
  ...uiRules,
  prettier,
);
