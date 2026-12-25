import type { Plugin } from 'vite';
import { rnw } from 'vite-plugin-rnw';
import react from '@storylite/renderer-react';
import { defineConfig } from '@storylite/storylite';

const cssInteropDoctorStub: Plugin = {
  name: 'ophinion-css-interop-doctor',
  enforce: 'pre',
  transform(_code, id) {
    if (!id.includes('react-native-css-interop/dist/doctor.js')) return null;
    return {
      code: [
        'export function verifyJSX() { return true; }',
        'export function verifyFlag() { return true; }',
        'export function verifyData() { return true; }',
      ].join('\n'),
      map: null,
    };
  },
};

const rnwExclude = /\/node_modules\/(?!react-native|@react-native|expo|@expo|nativewind)/;

export default defineConfig({
  stories: ['./stories/**/*.stories.tsx'],
  css: ['./global.css'],
  renderers: [{ ...react(), client: './.storylite/renderer.ts' }],
  vitePlugins: [
    cssInteropDoctorStub,
    ...rnw({
      jsxImportSource: 'nativewind',
      jsxRuntime: 'automatic',
      exclude: rnwExclude,
    }),
  ],
});
