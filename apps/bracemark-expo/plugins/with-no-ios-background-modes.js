// Takes `UIBackgroundModes` back out of the iOS Info.plist. Expo applies
// expo-task-manager's config plugin to any project that has the package, listed here or
// not, and it declares the `fetch` mode. The package is Android's here: package.json's
// `expo.autolinking.apple.exclude` keeps it out of the iOS build, so the declaration would
// name something the app never does, which App Review asks about.
//
// Adding a real iOS background mode? Then this has to go, or it will quietly remove it.
// docs/expo-dependencies.md, _expo-background-task + expo-task-manager_.
const { withInfoPlist } = require('expo/config-plugins');

module.exports = function withNoIosBackgroundModes(config) {
  return withInfoPlist(config, (config) => {
    delete config.modResults.UIBackgroundModes;
    return config;
  });
};
