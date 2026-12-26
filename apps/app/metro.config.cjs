const { getDefaultConfig } = require('expo/metro-config');
const { withNativeWind } = require('nativewind/metro');

const config = getDefaultConfig(__dirname);
// KaTeX loads its bundled woff2 fonts through the shared Markdown renderer.
if (!config.resolver.assetExts.includes('woff2')) config.resolver.assetExts.push('woff2');

module.exports = withNativeWind(config, {
  input: './global.css',
  disableTypeScriptGeneration: true,
});
