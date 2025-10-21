// metro.config.js
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Metro configuration for React Native 0.77+
 * This version keeps defaults and just ensures .ts / .tsx are recognized.
 *
 * Docs: https://reactnative.dev/docs/metro
 */

const defaultConfig = getDefaultConfig(__dirname);

module.exports = mergeConfig(defaultConfig, {
  transformer: {
    getTransformOptions: async () => ({
      transform: {
        experimentalImportSupport: false,
        inlineRequires: false, // set true if you want faster startup
      },
    }),
  },
  resolver: {
    sourceExts: ['tsx', 'ts', 'js', 'jsx', 'json'], // include TypeScript
  },
});
