// The on-disk half of the expo local store: where decrypted `files/` CONTENT
// lives (db.ts header — file bytes never enter SQLite or the JS heap;
// BracemarkFileCrypto decrypts ciphertext path-to-path and expo-image renders the
// plaintext file:// URI directly). This module owns the directory, the
// path↔location mapping, and the raw file operations, so every consumer derives
// locations one way; the sync engine (sync/engine.ts) composes them into the
// materialize/upload pipelines.
//
// Locations are DERIVED, never persisted: iOS moves the app container between
// app updates, so a stored absolute file:// URI goes stale (db.ts). Only the
// relative layout below is stable.

import { Directory, File, Paths } from 'expo-file-system';

import { newId } from '@stxapps/expo-crypto';

import { createBoundedCache } from '../lib/bounded-cache';
import { newScratchFile } from './cache-files';

// All plaintext blobs live under one directory in the app's document storage
// (survives relaunches; not the cache dir, which the OS may purge — a purge
// would silently re-break "already downloaded" bookkeeping in `items`).
const DATA_FILES_DIR = 'bracemark-files';

// Built once. A Directory's constructor joins its path through the URL polyfill on
// the JS thread, and every row's preview image resolves through here
// (`readFileUris`, one lookup per image as rows mount): profiled on the iPhone
// simulator's first scroll through 1,000 links (2026-12-10, `--profile`),
// rebuilding it was 704 ms of a 12.4 s busy window, more than the commits' context
// walk costs. A Directory holds a path, not a snapshot — `exists`, `create` and
// `delete` ask the disk each time — so clearDataFiles removing the folder leaves
// this one as good as a new one.
let filesDir: Directory | undefined;
function dataFilesDir(): Directory {
  filesDir ??= new Directory(Paths.document, DATA_FILES_DIR);
  return filesDir;
}

// The on-disk location for an `items` path (`files/f_abc.enc`). Paths are flat
// random-id names within their namespace, so encoding the ONE separator keeps
// the mapping bijective without nested directories.
//
// Cached per path (lib/bounded-cache.ts): a File's constructor runs the URL
// polyfill too, and `readFileUris` re-resolves every watched image on each write
// to the table it watches — 332 ms of the same profiled window after the
// directory above was built once. Safe to share because nothing moves or renames
// one of these (`move`/`rename` would change the object's own path): callers read
// `uri`, `exists`, `size` or `bytes()`, or `write`, `create`, `delete` and copy
// INTO it, all of which ask the disk. Cleared with the files (clearDataFiles).
// `dir`, for a caller that already holds this store's directory, is that same
// Directory now; a different one is built uncached.
const DATA_FILE_CACHE_MAX = 2_000;
const dataFiles = createBoundedCache<string, File>(DATA_FILE_CACHE_MAX);
export function dataFileFor(path: string, dir: Directory = dataFilesDir()): File {
  const build = () => new File(dir, path.replaceAll('/', '%2F'));
  return dir === dataFilesDir() ? dataFiles.get(path, build) : build();
}

// Make sure the blobs directory exists before a materialize writes into it —
// it's created lazily (first content download), and clearDataFiles removes it
// whole.
export function ensureDataFilesDir(): void {
  const dir = dataFilesDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
}

// Remove one path's decrypted blob, if materialized — the file half of dropping
// a content record (server delete, or a changed record invalidating the old
// bytes). Missing file is a no-op: a never-downloaded row has no file.
export function deleteDataFile(path: string): void {
  const file = dataFileFor(path);
  if (file.exists) file.delete();
}

// The directory resolved once for the whole list. `dataFilesDir()` used to build a
// new Directory (and its URL) per call, and through dataFileFor per path that was
// most of a 566 ms stall when a preview pull re-stored 333 image records at once
// (docs/e2e.md, _the render leg_, **late previews**). It is built once now, and
// each path's File is cached (dataFileFor), so the loop pays the disk and nothing else.
export function deleteDataFiles(paths: string[]): void {
  if (paths.length === 0) return;
  const dir = dataFilesDir();
  if (!dir.exists) return; // nothing was ever materialized, so nothing to drop
  for (const path of paths) {
    const file = dataFileFor(path, dir);
    if (file.exists) file.delete();
  }
}

// A fresh scratch location for one in-transit CIPHERTEXT blob (downloaded .enc
// before native decrypt, or native encrypt output before upload). Lives under
// the cache dir on purpose — transient by definition, so an OS purge costs
// nothing — and uniquely named so concurrent transfers never collide. The caller
// deletes it when the transfer settles; it sits in cache-files.ts's scratch
// directory, so what a killed transfer left goes with the sign-out sweep.
export function newTempEncFile(): File {
  return newScratchFile(`enc-${newId()}`);
}

// Remove every decrypted blob — the file-system half of the `items` wipe, called
// by clear-data (sign-out) and delete-all-data. Recursive delete of the whole
// directory; recreated lazily by the next materialize.
export function clearDataFiles(): void {
  // The cached Files name this account's blobs: forgotten with them.
  dataFiles.clear();
  const dir = dataFilesDir();
  if (dir.exists) dir.delete();
}
