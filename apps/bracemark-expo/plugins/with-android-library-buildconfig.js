const { withProjectBuildGradle } = require('expo/config-plugins');

/**
 * Turns `buildConfig` back on for the Android library modules that read their
 * own `BuildConfig` but never declare it — today expo-iap alone.
 *
 * Android Gradle Plugin 9 (React Native 0.88, Expo SDK 58) stopped generating a
 * library's `BuildConfig` class unless the library asks for it with
 * `buildFeatures { buildConfig = true }`. The old project-wide switch,
 * `android.defaults.buildfeatures.buildconfig`, is gone with it. expo-iap 4.x
 * calls `BuildConfig.DEBUG` (`ExpoIapLog.kt`) and asks for nothing, so its
 * `compileDebugKotlin` failed with "Unresolved reference 'BuildConfig'" and so
 * did the whole `assembleDebug` (2026-12-16). Its last 4.x release (4.7.2) is
 * the same, and 6.x is a major move of the purchase API (docs/iap.md), so it
 * waits for its own change.
 *
 * The flag goes on from the root project, as the library's plugin is applied,
 * so it lands before AGP reads it. Nothing here touches a module that is not
 * listed. Drop a name when its library declares the feature itself; drop the
 * plugin when the list is empty. → docs/dependency-upgrades.md, the expo-iap
 * 4 → 6 entry, which retires it.
 *
 * `android/` is CNG output (`prebuild --clean`), so this is regenerated on each
 * prebuild.
 */
const LIBRARIES = ['expo-iap'];

const MARKER = '// bracemark: library buildConfig';

const BLOCK = `
${MARKER} — see plugins/with-android-library-buildconfig.js
subprojects { sub ->
  if (${JSON.stringify(LIBRARIES)}.contains(sub.name)) {
    sub.plugins.withId('com.android.library') {
      sub.android.buildFeatures.buildConfig = true
    }
  }
}
`;

const withAndroidLibraryBuildConfig = (config) =>
  withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error('with-android-library-buildconfig: expected a groovy build.gradle');
    }
    if (!cfg.modResults.contents.includes(MARKER)) {
      cfg.modResults.contents += BLOCK;
    }
    return cfg;
  });

module.exports = withAndroidLibraryBuildConfig;
