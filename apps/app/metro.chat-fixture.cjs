// Playwright-only Metro config. Aliases the shell context's model dependency to the fixture
// implementation so the real app shell runs against a deterministic workspace source/catalog.
// Only loaded through EXPO_OVERRIDE_METRO_CONFIG for the fixture bundle; production config untouched.
const path = require('node:path');

const base = require('./metro.config.cjs');

const contextFile = path.resolve(__dirname, 'src/shell/context.tsx');
const fixtureModel = path.resolve(__dirname, 'browser-fixture/shell-model.ts');
const previousResolveRequest = base.resolver.resolveRequest;

base.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === './model' && path.resolve(context.originModulePath) === contextFile) {
    return { type: 'sourceFile', filePath: fixtureModel };
  }
  return previousResolveRequest(context, moduleName, platform);
};

module.exports = base;
