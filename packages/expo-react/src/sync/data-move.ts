// One file's trip from the old key to the new one (docs/cryptography.md, _rotating the
// DEK_): the expo sibling of web-react's sync/data-move.ts. The run itself is
// @stxapps/shared's runDataMove.
//
// The one divergence is `files/`, whose bytes never enter the JS heap: they go from file to
// file through the native layer, as a sync's do (data/file-store.ts). Everything else is
// a few KB and takes the shared path.

import {
  decryptEntity,
  decryptFile,
  encryptEntity,
  encryptFile,
  newId,
} from '@stxapps/expo-crypto';
import {
  type DataMoveFile,
  DataMoveSealError,
  DataMoveSizeError,
  FILES_PREFIX,
  isTransientBlobError,
  resealBlob,
  retryTransientBlobTransfer,
} from '@stxapps/shared';

import { newScratchFile } from '../data/cache-files';
import { getBlob, getBlobToFile, putBlob, putBlobFromFile } from './r2';

/** The mover's `copy`, for a pair of keys. It never touches this device's own library. */
export function copyUnderNewKey(oldKey: Uint8Array, newKey: Uint8Array) {
  return async (file: DataMoveFile): Promise<string | undefined> => {
    if (file.path.startsWith(FILES_PREFIX)) return copyFile(oldKey, newKey, file);
    const { path, size, get, put } = file;
    const sealed = await retryTransientBlobTransfer(
      () => getBlob(get.url, get.authorization),
      isTransientBlobError,
    );
    const resealed = await resealBlob({ path, size }, sealed, {
      openOld: (blob, p) => decryptEntity(oldKey, blob, p),
      sealNew: (data, p) => encryptEntity(newKey, data, p),
      openNew: (blob, p) => decryptEntity(newKey, blob, p),
    });
    return retryTransientBlobTransfer(
      () => putBlob(put.url, resealed, put.authorization),
      isTransientBlobError,
    );
  };
}

// resealBlob, file to file: the same steps in the same order, and the same check before the
// upload. MD5 stands in for the byte comparison, which would need both copies in memory. It
// looks for a fault of this device, not for an attacker: GCM has already answered for those.
//
// ⚠ TWO OF THESE ARE THE FILE IN THE CLEAR. They go with the others when this settles, and
// what a killed app leaves is clearCacheFiles' (data/cache-files.ts).
async function copyFile(
  oldKey: Uint8Array,
  newKey: Uint8Array,
  { path, size, get, put }: DataMoveFile,
): Promise<string | undefined> {
  const id = newId();
  const sealed = newScratchFile(`move-old-${id}`);
  const plain = newScratchFile(`move-plain-${id}`);
  const resealed = newScratchFile(`move-new-${id}`);
  const check = newScratchFile(`move-check-${id}`);
  try {
    await retryTransientBlobTransfer(
      () => getBlobToFile(get.url, sealed, get.authorization),
      isTransientBlobError,
    );
    await decryptFile(sealed.uri, plain.uri, oldKey, path);
    await encryptFile(plain.uri, resealed.uri, newKey, path);
    try {
      await decryptFile(resealed.uri, check.uri, newKey, path);
    } catch (cause) {
      throw new DataMoveSealError(path, { cause });
    }
    const before = plain.info({ md5: true });
    const after = check.info({ md5: true });
    if (!before.md5 || before.md5 !== after.md5 || before.size !== after.size) {
      throw new DataMoveSealError(path);
    }
    if (resealed.size !== size) throw new DataMoveSizeError(path);
    return await retryTransientBlobTransfer(
      () => putBlobFromFile(put.url, resealed, put.authorization),
      isTransientBlobError,
    );
  } finally {
    for (const file of [sealed, plain, resealed, check]) if (file.exists) file.delete();
  }
}

let last: Promise<unknown> = Promise.resolve();

/**
 * Run `work` alone in this app. Signing out and in again can start one while the last is
 * still finishing its files.
 */
export function withMoveLock<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const run = last.then(() => {
    signal?.throwIfAborted();
    return work();
  });
  last = run.catch(() => undefined);
  return run;
}
