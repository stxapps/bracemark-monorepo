// Two jest resolvers, chained, because a jest config takes exactly one.
//
// - React Native's (jest-expo's preset sets it): lifts `react-native`'s
//   `exports` map so deep `react-native/Libraries/…` paths still resolve and can
//   be mocked. Replacing it would break every spec that reaches one.
// - Reanimated's (its "Testing with Jest" guide): sends Reanimated's web-only
//   files and all of react-native-worklets to their web builds. From Reanimated
//   4.7 / worklets 0.13 neither notices jest by itself — jest-expo resolves their
//   `.native` files, where the jest check is hard-wired to false — so without it
//   they ask for a native runtime that isn't there.
//
// Reanimated's runs first and falls through to React Native's wherever it would
// have called jest's default; React Native's then calls the real default.
const reactNativeResolver = require('@react-native/jest-preset/jest/resolver');
const reanimatedResolver = require('react-native-reanimated/jest/resolver');

/** @type {import('jest-resolve').SyncResolver} */
module.exports = (request, options) =>
  reanimatedResolver(request, {
    ...options,
    defaultResolver: (innerRequest, innerOptions) =>
      reactNativeResolver(innerRequest, {
        ...innerOptions,
        defaultResolver: options.defaultResolver,
      }),
  });
