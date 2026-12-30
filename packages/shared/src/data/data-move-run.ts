import { type ApiClient, apiErrorCode } from '../api/client';
import { withRetry } from '../api/retry';
import { mapLimit } from '../async/pool';
import { BlobUnreadableError } from '../crypto/blob-unreadable-error';
import { BlobVersionError } from '../crypto/blob-version-error';
import { BlobRequestError } from '../sync/blob-transfer';
import { MAX_COMMIT_OPS } from '../sync/endpoints';
import { isTransientSyncFailure, SET_OUTAGE_FAILURES, SyncIncompleteError } from '../sync/retry';
import {
  DATA_MOVE_ERROR,
  dataMoveCommitEndpoint,
  type DataMoveCommitFile,
  type DataMoveFile,
  type DataMoveMoving,
  dataMoveNextEndpoint,
  type DataMoveNextResponse,
  dataMoveOpenEndpoint,
  dataMovePrepareEndpoint,
  dataMoveSettleEndpoint,
  type DataMoveSettleFile,
  dataMoveSignEndpoint,
  dataMoveStatusEndpoint,
} from './data-move';

// THE MOVER: copies an account's files from the old keys to the new ones after a key
// rotation, and opens the new copy when nothing is left (data/data-move.ts, the contract).
// Platform-free, like the import and export runs beside it: what a device can't share is
// one file's round trip, which it passes in as `copy`.
//
// It keeps NO record of its own. What is left is the server's to say, so this can be
// stopped at any line, by a closed tab or a dead battery, and run again from the top on
// this device or another.
//
// ⚠ IT NEVER TOUCHES THE LOCAL STORE. The copy is made from the server's files and not from
// this device's, which may be missing some, and may hold edits the server hasn't seen. So
// fields a newer app wrote survive, and the library stays usable while this runs.

/** The old file changed after it was listed, so its URLs are for the wrong size. */
export class DataMoveSizeError extends Error {
  constructor(path: string) {
    super(`${path} is not the size it was signed for`);
    this.name = 'DataMoveSizeError';
  }
}

/** A file this device re-sealed didn't open again. A fault here, not in the library. */
export class DataMoveSealError extends Error {
  constructor(path: string, options?: { cause?: unknown }) {
    super(`${path} could not be checked after it was re-sealed`, options);
    this.name = 'DataMoveSealError';
  }
}

export interface DataMoveProgress {
  /** Files copied or settled, of `total`, by every device together. */
  done: number;
  total: number;
  /** `finishing`: nothing is left to copy, and the new copy is being opened. */
  phase: 'copying' | 'finishing';
}

export type DataMoveResult =
  | { result: 'open' }
  // Everything else is copied. These wait for a person (`acceptUnreadable`). `newer` of them
  // are in a format this version doesn't know, so an update may open those.
  | { result: 'unreadable'; count: number; newer: number };

export interface DataMoveDeps {
  /** Bound to one session, as a sync cycle's is: the new keys' session. */
  api: ApiClient;
  /**
   * One file: read `get`, open it with the old key, seal it with the new one, open THAT to
   * check it, write it to `put`. Resolves with the write's receipt. Transient failures are
   * retried inside. Throws BlobUnreadableError, or BlobVersionError, only for the file as the
   * old copy has it.
   */
  copy: (file: DataMoveFile) => Promise<string | undefined>;
  onProgress?: (progress: DataMoveProgress) => void;
  /** Stops between files. What is under way finishes and is committed. */
  signal?: AbortSignal;
  /** The number of files that can't be copied, `newer` included, a person agreed to lose. */
  acceptUnreadable?: number;
  /** "Try again": the unreadable files get another chance first. */
  retryUnreadable?: boolean;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

// A batch is one sign and one commit. It has to be uploaded within the five minutes its
// write URLs live, so it is capped by weight as well as by count: 24 MB both ways is about
// that on a 1.5 Mbps line.
const BATCH_FILES = MAX_COMMIT_OPS;
const BATCH_BYTES = 24 * 1024 * 1024;

// Files at once. Small ones wait on the network, large ones on bandwidth and memory: the
// sync engines' split (web-react sync/engine.ts), and narrower than their widest because
// each file here is a read, a write and up to four copies in memory.
const SMALL_AT_ONCE = 48;
const LARGE_AT_ONCE = 4;
const LARGE_BYTES = 256 * 1024;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Listed = DataMoveNextResponse['files'];

export async function runDataMove(deps: DataMoveDeps): Promise<DataMoveResult> {
  try {
    return await run({ ...deps, api: withRetry(deps.api) });
  } catch (err) {
    // Another device finished it, or this one did and the answer was lost.
    if (apiErrorCode(err) === DATA_MOVE_ERROR.over) return { result: 'open' };
    throw err;
  }
}

async function run(deps: DataMoveDeps): Promise<DataMoveResult> {
  const { api, signal, sleep = defaultSleep } = deps;
  for (;;) {
    signal?.throwIfAborted();
    if ((await api.call(dataMovePrepareEndpoint, {})).complete) break;
  }

  let retry: boolean | undefined;
  const rechecked = new Set<string>();
  for (;;) {
    const before = await movingStatus(api);
    if (!before) return { result: 'open' };
    const pass = createPass(deps, before, rechecked);
    // Nobody has to ask when some are `newer`: this may be the version that knows them. Not
    // when a person has just agreed to lose them.
    retry ??=
      deps.retryUnreadable === true || (before.newer > 0 && deps.acceptUnreadable === undefined);
    // The unreadable ones only once per run, or a file that never opens would be read
    // for as long as the app is.
    if (retry) await copyAll(pass, true);
    retry = false;
    if (before.left > 0) await copyAll(pass, false);

    deps.onProgress?.({ done: before.total, total: before.total, phase: 'finishing' });
    const answer = await api.call(dataMoveOpenEndpoint, {
      acceptUnreadable: deps.acceptUnreadable ?? 0,
    });
    if (answer.result === 'open') return { result: 'open' };
    if (answer.result === 'unreadable') return answer;
    if (answer.result === 'wait') {
      await sleepUnlessAborted(sleep(answer.retryAfterSeconds * 1000), signal);
      continue;
    }
    // `unfinished`. Go round again while going round helps: what failed gets fresh URLs.
    // A pass that settled nothing would only fail the same way, so that ends the run and
    // the caller's timer, or a person, starts the next.
    if (pass.settled === 0) throw pass.lastError ?? new SyncIncompleteError(before.left);
  }
}

// The wait can be minutes, and the caller holds this device's move lock until the run ends.
async function sleepUnlessAborted(slept: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return slept;
  signal.throwIfAborted();
  let stop = () => undefined as void;
  const aborted = new Promise<void>((resolve) => {
    stop = resolve;
    signal.addEventListener('abort', stop, { once: true });
  });
  await Promise.race([slept, aborted]);
  signal.removeEventListener('abort', stop);
  signal.throwIfAborted();
}

async function movingStatus(api: ApiClient): Promise<DataMoveMoving | null> {
  const status = await api.call(dataMoveStatusEndpoint, {});
  return status.state === 'moving' ? status : null;
}

interface Pass {
  deps: DataMoveDeps;
  total: number;
  done: number;
  settled: number;
  failures: number;
  /** Files the server has looked at and left `todo`, over the whole run. */
  rechecked: Set<string>;
  lastError?: unknown;
}

function createPass(
  deps: DataMoveDeps,
  { total, left }: DataMoveMoving,
  rechecked: Set<string>,
): Pass {
  const pass = { deps, total, done: total - left, settled: 0, failures: 0, rechecked };
  deps.onProgress?.({ done: pass.done, total, phase: 'copying' });
  return pass;
}

// Every page once. `next` wraps round for as long as anything is left, so a page of files
// this pass has already tried means it has been all the way.
async function copyAll(pass: Pass, unreadable: boolean): Promise<void> {
  const { api, signal } = pass.deps;
  const tried = new Set<string>();
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const { files } = await api.call(dataMoveNextEndpoint, {
      ...(after !== undefined ? { after } : {}),
      ...(unreadable ? { unreadable } : {}),
    });
    const fresh = files.filter(({ path }) => !tried.has(path));
    if (fresh.length === 0) return;
    for (const { path } of fresh) tried.add(path);
    after = files[files.length - 1].path;
    for (const batch of batches(fresh)) {
      signal?.throwIfAborted();
      await copyBatch(pass, batch, unreadable);
    }
  }
}

// Exported for its spec.
export function batches(files: Listed): string[][] {
  const out: string[][] = [];
  let bytes = 0;
  for (const { path, size } of files) {
    const current = out[out.length - 1];
    if (!current || current.length >= BATCH_FILES || bytes + size > BATCH_BYTES) {
      out.push([path]);
      bytes = size;
    } else {
      current.push(path);
      bytes += size;
    }
  }
  return out;
}

async function copyBatch(pass: Pass, paths: string[], retry: boolean): Promise<void> {
  const { api, signal } = pass.deps;
  const { files } = await api.call(dataMoveSignEndpoint, {
    paths,
    ...(retry ? { retry } : {}),
  });

  const landed: DataMoveCommitFile[] = [];
  const settle: DataMoveSettleFile[] = [];
  let stop: unknown;
  const one = async (file: DataMoveFile) => {
    // Not a throw: what has landed must still be committed below.
    if (stop !== undefined || signal?.aborted) return;
    try {
      const outcome = await copyOne(pass.deps, file);
      if ('receipt' in outcome) landed.push({ path: file.path, receipt: outcome.receipt });
      else settle.push({ path: file.path, outcome: outcome.settle });
    } catch (err) {
      pass.lastError = err;
      pass.failures += 1;
      // One that a later pass may get past is left as it is. A fault of this device or
      // this version isn't one, and neither is an outage.
      if (!isTransientSyncFailure(err) || pass.failures >= SET_OUTAGE_FAILURES) stop = err;
    }
  };
  await Promise.all([
    mapLimit(
      files.filter((f) => f.size <= LARGE_BYTES),
      SMALL_AT_ONCE,
      one,
    ),
    mapLimit(
      files.filter((f) => f.size > LARGE_BYTES),
      LARGE_AT_ONCE,
      one,
    ),
  ]);

  if (landed.length > 0) {
    const { done } = await api.call(dataMoveCommitEndpoint, { files: landed });
    pass.settled += done.length;
    // A retried file was never among the ones left.
    if (!retry) pass.done = Math.min(pass.total, pass.done + done.length);
  }
  if (settle.length > 0) {
    const { states } = await api.call(dataMoveSettleEndpoint, { files: settle });
    const over = states.filter(({ state }) => state !== 'todo').length;
    // `todo` is a size the server has now corrected, and that is a step forward too, but
    // only once per file. One that keeps coming back would otherwise be downloaded in pass
    // after pass, with nothing to end the run.
    const corrected = states.filter(
      ({ path, state }) => state === 'todo' && !pass.rechecked.has(path),
    );
    for (const { path } of corrected) pass.rechecked.add(path);
    pass.settled += retry ? 0 : over + corrected.length;
    if (!retry) pass.done = Math.min(pass.total, pass.done + over);
  }
  pass.deps.onProgress?.({ done: pass.done, total: pass.total, phase: 'copying' });
  if (stop !== undefined) throw stop;
}

type CopyOutcome = { receipt: string | undefined } | { settle: DataMoveSettleFile['outcome'] };

async function copyOne({ copy }: DataMoveDeps, file: DataMoveFile): Promise<CopyOutcome> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { receipt: await copy(file) };
    } catch (err) {
      // A download can be damaged on the way, so it takes two to call a file unreadable.
      if (err instanceof BlobUnreadableError) {
        if (attempt === 0) continue;
        return { settle: 'unreadable' };
      }
      // ⚠ NOT A REASON TO STOP. One such file would otherwise keep the whole library from ever
      // moving, with syncing off on every device, and anybody who can write to the account can
      // make one. So the rest is copied, and a person decides about these.
      if (err instanceof BlobVersionError) return { settle: 'newer' };
      // Deleted or replaced around the time the keys changed. The server looks for itself.
      const gone = err instanceof BlobRequestError && err.method === 'GET' && err.status === 404;
      const resized = err instanceof BlobRequestError && err.method === 'PUT' && err.status === 400;
      if (gone || resized || err instanceof DataMoveSizeError) return { settle: 'recheck' };
      throw err;
    }
  }
}

/**
 * Re-seal one file's bytes, and check the result before anyone uploads it: after the move
 * it is the only copy. `copy` calls this between its read and its write.
 */
export async function resealBlob(
  { path, size }: Pick<DataMoveFile, 'path' | 'size'>,
  sealed: Uint8Array,
  crypt: {
    openOld: (blob: Uint8Array, path: string) => Promise<Uint8Array>;
    sealNew: (data: Uint8Array, path: string) => Promise<Uint8Array<ArrayBuffer>>;
    openNew: (blob: Uint8Array, path: string) => Promise<Uint8Array>;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  const data = await crypt.openOld(sealed, path);
  const resealed = await crypt.sealNew(data, path);
  let check: Uint8Array;
  try {
    check = await crypt.openNew(resealed, path);
  } catch (cause) {
    throw new DataMoveSealError(path, { cause });
  }
  if (check.length !== data.length || check.some((byte, i) => byte !== data[i])) {
    throw new DataMoveSealError(path);
  }
  if (resealed.byteLength !== size) throw new DataMoveSizeError(path);
  return resealed;
}
