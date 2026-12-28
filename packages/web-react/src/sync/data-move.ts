'use client';

// One file's trip from the old key to the new one, and the lock that keeps the whole copy
// to one tab (docs/cryptography.md, _rotating the DEK_). The run itself is
// @stxapps/shared's runDataMove.

import {
  type DataMoveFile,
  isTransientBlobError,
  resealBlob,
  retryTransientBlobTransfer,
} from '@stxapps/shared';
import { decryptEntity, encryptEntity } from '@stxapps/web-crypto';

import { getBlob, putBlob } from './r2';

// A browser's fetch rejects with a TypeError when the connection fails, which the shared
// test can't know. Never while offline: the attempt couldn't land (sync/engine.ts).
function isTransient(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return err instanceof TypeError || isTransientBlobError(err);
}

/** The mover's `copy`, for a pair of keys. It never touches this device's own library. */
export function copyUnderNewKey(oldKey: CryptoKey, newKey: CryptoKey) {
  return async ({ path, size, get, put }: DataMoveFile): Promise<string | undefined> => {
    const sealed = await retryTransientBlobTransfer(
      () => getBlob(get.url, get.authorization),
      isTransient,
    );
    const resealed = await resealBlob({ path, size }, sealed, {
      openOld: (blob, p) => decryptEntity(oldKey, blob, p),
      sealNew: (data, p) => encryptEntity(newKey, data, p),
      openNew: (blob, p) => decryptEntity(newKey, blob, p),
    });
    return retryTransientBlobTransfer(
      () => putBlob(put.url, resealed, put.authorization),
      isTransient,
    );
  };
}

const MOVE_LOCK_PREFIX = 'bracemark-data-move:';

/**
 * Run `work` in one tab at a time. A second tab waits here, and goes on from where the
 * first one stopped if that one is closed.
 *
 * ⚠ ITS OWN LOCK, never the sync cycle's (holdSyncCycles). Import and export both begin
 * with a cycle, so under that lock they would wait for the whole copy.
 */
export function withMoveLock<T>(
  username: string,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return work();
  return locks.request(`${MOVE_LOCK_PREFIX}${username}`, { signal }, work) as Promise<T>;
}
