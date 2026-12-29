// Extra running time from iOS while a push of the person's edits is under way
// (modules/bracemark-background-time has the platform's rules;
// docs/local-first-sync.md, _a push that outlives the screen_). SyncProvider asks for it
// through its `holdBackgroundTime` prop.
//
// iOS only, and a no-op wherever the module is absent: Android has a task of its own
// (background-upload.android.ts), and a build from before the module still runs.

import { requireOptionalNativeModule } from 'expo-modules-core';

type BackgroundTimeModule = { begin: (id: number) => void; end: (id: number) => void };

const backgroundTime = requireOptionalNativeModule<BackgroundTimeModule>('BracemarkBackgroundTime');

let lastId = 0;

// Returns the way to let go, safe to call twice.
export function holdBackgroundTime(): () => void {
  if (!backgroundTime) return () => undefined;
  const id = ++lastId;
  backgroundTime.begin(id);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    backgroundTime.end(id);
  };
}
