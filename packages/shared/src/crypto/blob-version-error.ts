// A blob whose first byte names a format this build doesn't know: a newer version of the
// app wrote it, and updating this one is what opens it. Never a reason to skip or drop the
// file, which is what tells it from BlobUnreadableError.
export class BlobVersionError extends Error {
  constructor(version: number | undefined, options?: { cause?: unknown }) {
    super(`Unknown blob format version: ${version ?? '?'}`, options);
    this.name = 'BlobVersionError';
  }
}
