import { useEffect } from 'react';
import { processColor } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { useCSSVariable } from 'uniwind';

import { useLocks } from '@stxapps/expo-react';

type CoverModule = { setCover: (enabled: boolean, background: number | null) => void };

// Optional, so a build from before the module still runs, and jest.
const cover = requireOptionalNativeModule<CoverModule>('BracemarkCover');

// Hides the app in the app switcher and in Recents while any lock is SET
// (modules/bracemark-cover; docs/locks.md, _the app switcher_).
//
// ⚠ Set, not open. Which locks are open changes in JS a moment before someone can leave the
// app, and the native side would hear of it after the picture was taken.
export function SwitcherCover() {
  const { status, appLock, listLocks } = useLocks();
  const token = useCSSVariable('--color-background');
  const enabled = appLock.exists || listLocks.size > 0;
  // Android's card needs the colour as an int. The native side ignores a null.
  const color = processColor(token);
  const background = typeof color === 'number' ? color : null;

  useEffect(() => {
    // Not known yet, and "no lock" would be a guess in the unsafe direction.
    if (status === 'checking') return;
    cover?.setCover(enabled, background);
  }, [status, enabled, background]);

  // Signing out unmounts this, and every screen with it, before the wipe takes the locks
  // (AuthGuard, 'ending'). So there is nothing left to cover.
  useEffect(() => () => cover?.setCover(false, null), []);

  return null;
}
