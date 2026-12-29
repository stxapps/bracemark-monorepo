// Everywhere but Android: nothing. iOS has no dependable way to run later, only a little
// longer (background-time.ts), and this file is what keeps expo-background-task out of its
// bundles. The real one is background-upload.android.ts.

export function defineBackgroundUpload(): void {
  // Nothing to define.
}

export function scheduleBackgroundUpload(): Promise<void> {
  return Promise.resolve();
}

export function settleBackgroundUpload(): Promise<void> {
  return Promise.resolve();
}

export function cancelBackgroundUpload(): Promise<void> {
  return Promise.resolve();
}
