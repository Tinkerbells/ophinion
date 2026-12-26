// Modifications Copyright 2026 Ophinion contributors. Adapted from Paseo 0.22.4 commit 594c54f07f3c24d1caad5cd17995a02f49293e58; desktop/GPUI platform omitted for Ophinion.
/**
 * @type {import('@react-native-community/cli-types').UserDependencyConfig}
 */
module.exports = {
  dependency: {
    platforms: {
      android: {
        cmakeListsPath: 'src/main/jni/CMakeLists.txt',
        componentDescriptors: [
          'EnrichedMarkdownTextComponentDescriptor',
          'EnrichedMarkdownComponentDescriptor',
          'EnrichedMarkdownTextInputComponentDescriptor',
        ],
      },
    },
  },
};
