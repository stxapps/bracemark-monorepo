// The native entry (package.json `main`). This used to be `expo-router/entry`
// directly; the iOS share extension's bundle request is the app's own
// `index.bundle` renamed to `index.share.bundle` (metro.config.js), which needs
// a literal index.js, so the router entry moved behind this shim
// (docs/share-sheet.md). Two things live here:
//
//  - the router app, exactly as before (`expo-router/entry` registers the root
//    component itself), with the polyfills evaluated FIRST — same rule as the
//    old first-line-of-_layout import (see src/polyfills.ts);
//  - the Android share activity's root: ShareActivity (modules/bracemark-share)
//    boots THIS bundle in the app's process and mounts 'bracemarkShare', so the
//    component must be registered in the main bundle. iOS does NOT use this —
//    the extension is a separate process with its own entry (index.share.js).
import './src/polyfills';
import 'expo-router/entry';

import { AppRegistry } from 'react-native';

import { ShareRoot } from './src/features/share/share-root';
import { defineBackgroundUpload } from './src/lib/background-upload';

// Here and not in a component: Android can start this bundle for the task alone, with
// nothing mounted (src/lib/background-upload.android.ts).
defineBackgroundUpload();

AppRegistry.registerComponent('bracemarkShare', () => ShareRoot);
