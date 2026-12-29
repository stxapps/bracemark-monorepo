import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useSync } from '@stxapps/expo-react';

import {
  cancelBackgroundUpload,
  scheduleBackgroundUpload,
  settleBackgroundUpload,
} from '../lib/background-upload';

// Keeps Android's background upload matched to the queue (lib/background-upload.android.ts;
// on iOS both calls do nothing). Leaving the app with edits unsent registers the task.
// Being in the app drops it, since the sync provider sends them from there.
export function BackgroundUploadBridge() {
  const { lastSyncAt } = useSync();

  useEffect(() => {
    if (AppState.currentState === 'active') void cancelBackgroundUpload();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void cancelBackgroundUpload();
      else if (state === 'background') void scheduleBackgroundUpload();
    });
    return () => sub.remove();
  }, []);

  // A cycle that was still running when the app left has ended. It may have sent it all.
  useEffect(() => {
    if (lastSyncAt !== null && AppState.currentState === 'background') {
      void settleBackgroundUpload();
    }
  }, [lastSyncAt]);

  return null;
}
