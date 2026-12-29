// What happens to a share's upload after the sheet has closed. saveSharedDraft hands the
// upload over as it starts (`onPush`), and each platform keeps it going its own way
// (docs/share-sheet.md, _the upload outlives the sheet_):
//
//   - iOS: hold the share extension's process, and its JavaScript, until the upload ends
//     (modules/bracemark-share, ShareUploadHold).
//   - Android: the save is in the app's own queue, so register the background upload now,
//     and drop it if this push sends everything. The app's own bridge can't: the process may
//     have been started for the share alone, with no app tree in it.

import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

import { scheduleBackgroundUpload, settleBackgroundUpload } from '../../lib/background-upload';

type ShareUploadModule = { begin: (id: number) => void; end: (id: number) => void };

const shareUpload =
  Platform.OS === 'ios'
    ? requireOptionalNativeModule<ShareUploadModule>('BracemarkShareUpload')
    : null;

let lastId = 0;

export function keepSharePushAlive(push: Promise<unknown>): void {
  if (Platform.OS === 'android') {
    void scheduleBackgroundUpload();
    void push.then(settleBackgroundUpload, settleBackgroundUpload);
    return;
  }
  if (!shareUpload) return;
  const id = ++lastId;
  shareUpload.begin(id);
  const end = () => shareUpload.end(id);
  push.then(end, end);
}
